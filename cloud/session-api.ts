/**
 * The Claude cloud sessions API, spoken directly.
 *
 * Ported from the Python session reader of ODI's workflow dispatcher via
 * prifly's `cloud/session-api.ts`. The endpoints are undocumented: creation
 * posts to `/v1/code/sessions`, turns are delivered as events, and the
 * transcript is read back through the endpoint `claude --teleport` uses.
 * Read tolerantly (`rows.ts`), write strictly.
 *
 * `fetch`, the clock and the sleep are handed in, so a test makes no network
 * call and waits for nothing. The pace and the 429 backoff are kept per
 * client, so two accounts never slow each other.
 */

import { type Fetch, USAGE_QUERY } from "../anthropic";
import type { CloudAuth } from "./accounts";
import { type EnvironmentChoice, parseEnvironmentRows, usableEnvironments } from "./environments";
import {
  CloudApiError,
  type EventsPage,
  fieldsOf,
  parseEnvelope,
  parseEventsPage,
  parseListing,
  type SessionRow,
  textOf,
} from "./rows";

export const API_BASE = "https://api.anthropic.com";
export const SESSIONS_PATH = "/v1/code/sessions";
/** Where an account's own GitHub connection is reported, under its organization. */
export const ACCOUNT_PATH = "/api/oauth/organizations";
/** Where a human makes that connection. */
export const CONNECT_GITHUB_URL = "https://claude.ai/code";
/** What `/usage` in the CLI reads: how much of the plan an account has spent. */
export const USAGE_PATH = "/api/oauth/usage";
/** The environments API is behind its own beta; the sessions API rejects it. */
const ENVIRONMENTS_BETA = "environments-2025-11-01";

/**
 * The families the API meters separately. A 429 is earned against one of
 * these, not against the account as a whole: the usage endpoint rate-limits
 * an order of magnitude harder than the sessions API and has answered 429 for
 * half an hour while session reads went through untouched.
 */
const RATE_LIMIT_FAMILIES = [USAGE_PATH, SESSIONS_PATH, "/v1/environments", ACCOUNT_PATH] as const;
/** The floor between two calls on one account: a loop with no natural gaps cannot outrun it. */
const MIN_INTERVAL_MS = 300;
/** Used when a 429 arrives without a `Retry-After` the server named itself. */
const DEFAULT_BACKOFF_MS = 60_000;
const TIMEOUT_MS = 30_000;

export type ApiDeps = {
  fetch: Fetch;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  /** The `User-Agent` of the usage call: `claude-cli/<version> (external, cli)`. */
  userAgent: () => Promise<string>;
  /** Floor between two calls of one account; tests pass 0. */
  intervalMs?: number;
};

function rateLimitFamily(path: string): string {
  const family = RATE_LIMIT_FAMILIES.find((candidate) => path.startsWith(candidate));
  // Guessing a path into a family would either gate traffic that was never
  // limited or leave a real limit ungated, and both fail silently.
  if (family === undefined) throw new Error(`no rate-limit family knows the path ${path}`);
  return family;
}

/** How long the server said to wait, when it said so in delta-seconds. */
function retryAfterMs(response: Response): number {
  const raw = (response.headers.get("Retry-After") ?? "").trim();
  return /^\d+$/.test(raw) ? Number(raw) * 1000 : DEFAULT_BACKOFF_MS;
}

function headersFor(
  auth: CloudAuth,
  beta: string | null,
  extra: Record<string, string>,
): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.token}`,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": beta ?? "ccr-byoc-2025-07-29",
    "x-organization-uuid": auth.organizationUuid,
    "Content-Type": "application/json",
    ...extra,
  };
}

/** The body of `POST /v1/code/sessions`. Deliberately has no `bridge` key (see `createSession`). */
export type CreateSessionBody = {
  title: string;
  environment_id: string;
  config: {
    model: string;
    sources: {
      type: "git_repository";
      url: string;
      revision: string;
      sparse_checkout_paths: string[];
    }[];
  };
};

export class SessionApi {
  private readonly deps: ApiDeps;
  /** Armed only after the server says 429, per account AND family. */
  private readonly backoffUntil = new Map<string, number>();
  /** Per account, not per family: one account is one client to the server. */
  private readonly lastCallAt = new Map<string, number>();

  constructor(deps: ApiDeps) {
    this.deps = deps;
  }

  /** True while this account's family of `path` is inside a 429's wait. */
  rateLimited(accountId: string, path: string): boolean {
    return (this.backoffUntil.get(`${accountId}:${rateLimitFamily(path)}`) ?? 0) > this.deps.now();
  }

  private async pace(accountId: string): Promise<void> {
    const last = this.lastCallAt.get(accountId);
    if (last !== undefined) {
      const wait = (this.deps.intervalMs ?? MIN_INTERVAL_MS) - (this.deps.now() - last);
      // Waits rather than refuses: every caller here wants the answer.
      if (wait > 0) await this.deps.sleep(wait);
    }
    this.lastCallAt.set(accountId, this.deps.now());
  }

  /**
   * One HTTP call; the only network seam in this file, which is what lets
   * every caller share one pace and one per-family backoff. A failed call's
   * body carries the server's actual reason (a bad payload key, an inactive
   * session), which the status alone drops, so it is read and re-raised.
   */
  private async request(
    auth: CloudAuth,
    method: "GET" | "POST",
    path: string,
    body: unknown = undefined,
    beta: string | null = null,
    extra: Record<string, string> = {},
  ): Promise<unknown> {
    const account = auth.credential.id;
    if (this.rateLimited(account, path)) {
      // Asking again inside the window is what turns one rate limit into a permanent one.
      throw new CloudApiError(429, "waiting out the rate limit the server named");
    }
    await this.pace(account);
    const response = await this.deps.fetch(`${API_BASE}${path}`, {
      method,
      headers: headersFor(auth, beta, extra),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) {
      if (response.status === 429) {
        this.backoffUntil.set(
          `${account}:${rateLimitFamily(path)}`,
          this.deps.now() + retryAfterMs(response),
        );
      }
      throw new CloudApiError(response.status, `${method} ${path}: ${raw.slice(0, 400)}`);
    }
    return raw === "" ? {} : JSON.parse(raw);
  }

  /**
   * Create a session. The body has no `bridge` key: that field declares the
   * session's worker is a locally-attached CLI client, and the server then
   * never provisions a cloud worker (the session sits at
   * WORKER_STATUS_UNSPECIFIED forever). `environment_id` belongs at the top
   * level; inside `config` it is a 400.
   */
  async createSession(auth: CloudAuth, body: CreateSessionBody): Promise<SessionRow> {
    return parseEnvelope(await this.request(auth, "POST", SESSIONS_PATH, body), "session");
  }

  async listSessions(auth: CloudAuth): Promise<SessionRow[]> {
    return parseListing(await this.request(auth, "GET", SESSIONS_PATH));
  }

  async fetchSession(auth: CloudAuth, sessionId: string): Promise<SessionRow> {
    return parseEnvelope(
      await this.request(auth, "GET", `${SESSIONS_PATH}/${sessionId}`),
      "response_shape",
    );
  }

  /**
   * One page of transcript events, from `cursor` on. A cursor is replayable
   * (verified against a live session), so a re-read can start at the cursor
   * that produced the last page instead of walking the whole transcript.
   */
  async fetchEventsPage(
    auth: CloudAuth,
    sessionId: string,
    cursor: string | null,
  ): Promise<EventsPage> {
    const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const path = `${SESSIONS_PATH}/${sessionId}/teleport-events${query}`;
    return parseEventsPage(await this.request(auth, "GET", path));
  }

  /** Give a session a turn. An archived one answers 409 `session_not_active`. */
  sendUserMessage(auth: CloudAuth, sessionId: string, text: string): Promise<void> {
    return this.postSessionEvent(auth, sessionId, {
      type: "user",
      uuid: crypto.randomUUID(),
      message: { role: "user", content: text },
    });
  }

  /** Put one event into a session's stream: the only way anything reaches it. */
  async postSessionEvent(
    auth: CloudAuth,
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.request(auth, "POST", `${SESSIONS_PATH}/${sessionId}/events`, {
      events: [{ payload }],
    });
  }

  /** End a session for good: it can never take another turn afterwards. */
  async archiveSession(auth: CloudAuth, sessionId: string): Promise<void> {
    await this.request(auth, "POST", `${SESSIONS_PATH}/${sessionId}/archive`, {});
  }

  /**
   * Why this account's sessions could not clone `repoSlug`, and its default
   * branch. Cloning is done by Anthropic's side with the GitHub connection made
   * at claude.ai/code: an account with none creates sessions that die in their
   * first second, and this is the only way to know BEFORE spending a session.
   * Unknown reads as no error: a 5xx or an unreachable endpoint says nothing
   * about the connection. Only the three codes that ARE an answer produce one.
   */
  async repoInfo(
    auth: CloudAuth,
    repoSlug: string,
  ): Promise<{ error: string; defaultBranch: string }> {
    const path = `${ACCOUNT_PATH}/${auth.organizationUuid}/code/repos/${repoSlug}`;
    try {
      const body = fieldsOf(await this.request(auth, "GET", path));
      return { error: "", defaultBranch: textOf(body["default_branch"]) };
    } catch (error) {
      if (!(error instanceof CloudApiError)) throw error;
      if (![401, 403, 404].includes(error.status)) return { error: "", defaultBranch: "" };
      return {
        error:
          `this Claude account cannot read ${repoSlug} on GitHub: connect GitHub ` +
          `for it at ${CONNECT_GITHUB_URL} (${error.status})`,
        defaultBranch: "",
      };
    }
  }

  /**
   * The account's cloud environments (where a session gets a worker) without
   * the Remote Control bridge entries, which stand for the reader's own
   * machines and cannot host a cloud session.
   */
  async listEnvironments(auth: CloudAuth): Promise<EnvironmentChoice[]> {
    const raw = await this.request(auth, "GET", "/v1/environments", undefined, ENVIRONMENTS_BETA);
    const rows = parseEnvironmentRows(raw);
    if (rows === null) throw new CloudApiError(0, "unreadable environments: not a listing");
    return usableEnvironments(rows);
  }

  /**
   * How much of its limits this account has spent: the endpoint's answer as it
   * came, through this client's pace and per-family 429 backoff. The query and
   * the CLI's User-Agent are what unlock `cedar_ember` (the "Reset for free"
   * offer) in the answer.
   */
  async fetchAccountUsage(auth: CloudAuth): Promise<unknown> {
    return this.request(auth, "GET", `${USAGE_PATH}${USAGE_QUERY}`, undefined, "oauth-2025-04-20", {
      "User-Agent": await this.deps.userAgent(),
    });
  }
}
