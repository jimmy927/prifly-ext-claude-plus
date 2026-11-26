/**
 * Every call this extension makes to Anthropic, and nothing else: the usage
 * read and the token renewal. `fetch` is handed in, so a test makes no network
 * call. These are the parts with the highest ban risk (see the README): they
 * call Anthropic's endpoints outside the Claude CLI with the CLI's own
 * User-Agent (usage) or the SDK's (renewal), as prifly's product did.
 */

import type { AccountLimitInfo } from "@prifly/extension-api";
import type { FreeReset } from "./freeResets";

/** `fetch` as these calls use it. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/**
 * `cedar_ember` (the "Reset for free" offer) is only in the response with
 * both this query and the full `claude-cli/<version> (external, cli)`
 * User-Agent; the bare `claude-cli/<version>` comes back
 * `ineligible_reason: "surface"` with no grants (measured 2026-09-29).
 */
export const USAGE_QUERY = "?cedar_ember=1&skip_spend=1";
export const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
/** The CLI renews on the same margin: a token with less left than this is renewed. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
/** Cloudflare bans a nondescript agent; the renewal sends the SDK's. */
export const SDK_USER_AGENT = "anthropic-sdk-typescript/prifly";
const HOUR_MS = 3_600_000;
const FIVE_HOURS = 5 * HOUR_MS;
const SEVEN_DAYS = 7 * 24 * HOUR_MS;

/** The `User-Agent` the usage endpoint gates `cedar_ember` on, from the CLI's version. */
export function cliUserAgent(version: string): string {
  return `claude-cli/${version} (external, cli)`;
}

/** The version in `claude --version` output ("2.1.287 (Claude Code)"), or null. */
export function parseVersion(out: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
}

/** GET the usage endpoint with an access token, as the CLI's `/usage` does. */
export function askUsage(fetchFn: Fetch, token: string, userAgent: string): Promise<Response> {
  return fetchFn(`${USAGE_URL}${USAGE_QUERY}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": userAgent,
    },
    signal: AbortSignal.timeout(15_000),
  });
}

/** What the token endpoint answers a refresh with. */
export type RefreshReply = {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  refreshTokenExpiresIn: number | null;
  scope: string | null;
};

/** The token endpoint turned the refresh token down (400): the login must be done again. */
export class RefreshRefusedError extends Error {
  constructor() {
    super("this login's refresh token is no longer accepted; log in to it again");
    this.name = "RefreshRefusedError";
  }
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** The reply of a renewal, or an error naming what is wrong with it. */
export function parseRefreshReply(raw: unknown): RefreshReply {
  const body = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const access = body["access_token"];
  const expiresIn = optionalNumber(body["expires_in"]);
  if (typeof access !== "string" || access === "" || expiresIn === null) {
    throw new Error("the token endpoint's answer has no access_token and expires_in");
  }
  const refresh = body["refresh_token"];
  const scope = body["scope"];
  return {
    accessToken: access,
    refreshToken: typeof refresh === "string" ? refresh : null,
    expiresIn,
    refreshTokenExpiresIn: optionalNumber(body["refresh_token_expires_in"]),
    scope: typeof scope === "string" ? scope : null,
  };
}

/** POST `grant_type=refresh_token` for a stored refresh token and its scopes. */
export async function postRefresh(
  fetchFn: Fetch,
  refreshToken: string,
  scopes: readonly string[],
): Promise<RefreshReply> {
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": SDK_USER_AGENT,
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: scopes.join(" "),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  if (response.status === 400) throw new RefreshRefusedError();
  if (!response.ok) throw new Error(`renewing the CLI's token: ${response.status}`);
  return parseRefreshReply(JSON.parse(raw));
}

type RawLimit = {
  kind?: unknown;
  percent?: unknown;
  resets_at?: unknown;
  scope?: { model?: { display_name?: unknown } } | null;
};

function modelOf(limit: RawLimit): string {
  const name = limit.scope?.model?.display_name;
  return typeof name === "string" ? name : "";
}

type Shape = Pick<AccountLimitInfo, "label" | "title" | "windowMs">;

/** The bar's name for a window, or null for a kind this build does not know. */
function limitShape(kind: unknown, model: string): Shape | null {
  if (kind === "session") return { label: "5h", title: "5-hour session", windowMs: FIVE_HOURS };
  if (kind === "weekly_all") {
    return { label: "7d", title: "Weekly, all models", windowMs: SEVEN_DAYS };
  }
  if (kind === "weekly_scoped") {
    return {
      label: `7${model.slice(0, 1) || "?"}`,
      title: `Weekly, ${model || "one model"} only`,
      windowMs: SEVEN_DAYS,
    };
  }
  return null;
}

function accountLimit(limit: RawLimit): AccountLimitInfo | null {
  const shape = limitShape(limit.kind, modelOf(limit));
  if (shape === null) return null;
  const resets = typeof limit.resets_at === "string" ? Date.parse(limit.resets_at) : Number.NaN;
  return {
    ...shape,
    usedPercent: typeof limit.percent === "number" ? limit.percent : 0,
    resetsAt: Number.isNaN(resets) ? null : resets,
  };
}

/** The limits of a usage answer; a kind this build does not know is left out. */
export function limitsOf(body: unknown): AccountLimitInfo[] {
  const raw =
    typeof body === "object" && body !== null && "limits" in body && Array.isArray(body.limits)
      ? (body.limits as RawLimit[])
      : [];
  return raw.map(accountLimit).filter((limit) => limit !== null);
}

type RawGrant = { resets_left?: unknown; usable_now?: unknown; ends_at?: unknown };

/**
 * The free weekly-limit resets ("Reset for free"): `resets_left` summed over
 * every grant that still has one, `usableNow`/`endsAt` from the one ending
 * soonest. Null with no live grant, or where `cedar_ember` is null.
 */
export function freeResetOf(body: unknown): FreeReset | null {
  const cedar =
    typeof body === "object" && body !== null && "cedar_ember" in body
      ? (body.cedar_ember as { grants?: unknown } | null)
      : null;
  const grants = cedar !== null && Array.isArray(cedar.grants) ? (cedar.grants as RawGrant[]) : [];
  const live = grants
    .map((grant) => ({
      left: typeof grant.resets_left === "number" ? grant.resets_left : 0,
      usableNow: grant.usable_now === true,
      endsAt: typeof grant.ends_at === "string" ? Date.parse(grant.ends_at) : Number.NaN,
    }))
    .filter((grant) => grant.left > 0 && !Number.isNaN(grant.endsAt));
  if (live.length === 0) return null;
  const soonest = live.reduce((a, b) => (a.endsAt <= b.endsAt ? a : b));
  return {
    left: live.reduce((sum, grant) => sum + grant.left, 0),
    usableNow: soonest.usableNow,
    endsAt: soonest.endsAt,
  };
}

/** Why the limits are missing for a status other than 401, in the reader's words. */
export function usageRefusal(status: number): string {
  if (status === 403) return `Limits hidden: this login's token may not read its usage (${status})`;
  if (status === 429) return `Limits not read: asked too often, trying again later (${status})`;
  if (status >= 500) return `Limits not read: Anthropic's usage service is down (${status})`;
  return `Limits not read: the usage service answered ${status}`;
}

/** What is said for a login whose organization Anthropic serves no OAuth to. */
export const NO_OAUTH = "Anthropic refuses this login: its organization does not allow OAuth.";

/** Why a 403 is a refusal of the login itself, or "" for one that is not. */
export function organizationRefusal(body: string): string {
  const refused =
    body.includes("oauth_not_allowed") ||
    body.includes("OAuth authentication is currently not allowed for this organization");
  return refused ? NO_OAUTH : "";
}
