/**
 * Connecting a Claude account for cloud sessions, the way the Claude Code CLI
 * does it: authorization code with PKCE, using the CLI's own client id. This
 * is the highest-risk part of the extension (README): Anthropic's OAuth
 * client id belongs to Claude Code, and this uses it outside Claude Code.
 *
 * Two redirects exist and both are the CLI's: a loopback server on this
 * machine (`loopback.ts`), and a manual page that renders `code#state` for the
 * reader to paste. The redirect chosen at the authorize step is the one the
 * exchange must repeat; the token endpoint compares them.
 *
 * Ported from prifly's `apps/desktop-host/src/cloud/oauth.ts` (commit
 * 35769708), comments included: each one is a failure someone already paid
 * for. `fetch` is handed in, so a test makes no network call.
 */

import { createHash, randomBytes } from "node:crypto";
import { CLIENT_ID, type Fetch, REFRESH_MARGIN_MS, SDK_USER_AGENT, TOKEN_URL } from "../anthropic";

export { CLIENT_ID, REFRESH_MARGIN_MS, TOKEN_URL };

/**
 * Subscription accounts approve here; the platform.claude.com authorize host
 * is the console's own login and just bounces a Max user to a sign-in page.
 * This is the CLI's `CLAUDE_AI_AUTHORIZE_URL`, which 307s on to claude.ai.
 */
export const AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
/** The redirect that renders the code for a human to copy, for when no loopback port can be had. */
export const MANUAL_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
/**
 * `user:sessions:claude_code` is the one the sessions API actually gates on:
 * without it every call comes back 403 "does not meet scope requirement".
 */
export const SCOPES = "user:profile user:inference user:sessions:claude_code user:mcp_servers";

/**
 * The login could not be started or completed.
 *
 * `restartRequired` is what the UI has to act on: an authorization code is
 * single use, so once it is spent (exchanged, or belonging to an attempt that
 * no longer exists) retrying the same paste can only fail again.
 */
export class ClaudeLoginError extends Error {
  readonly restartRequired: boolean;
  /** The token endpoint's OAuth `error` ("invalid_grant"), "" when the failure did not come from it. */
  readonly oauthError: string;

  constructor(message: string, restartRequired = false, oauthError = "") {
    super(message);
    this.name = "ClaudeLoginError";
    this.restartRequired = restartRequired;
    this.oauthError = oauthError;
  }
}

/** The OAuth `error` code of a token endpoint failure body, "" when the body names none. */
export function oauthErrorOf(raw: string): string {
  try {
    const body: unknown = JSON.parse(raw);
    if (typeof body !== "object" || body === null || !("error" in body)) return "";
    return typeof body.error === "string" ? body.error : "";
  } catch (error) {
    if (error instanceof SyntaxError) return "";
    throw error;
  }
}

const base64url = (bytes: Buffer): string => bytes.toString("base64url");

/** A fresh PKCE verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

/** An unguessable `state` for one attempt. */
export function newState(): string {
  return base64url(randomBytes(24));
}

/** How the code gets back here. */
export type LoginMode = "browser" | "paste";

/** One login in progress: what the authorize URL promised, kept until the code arrives. */
export type LoginAttempt = {
  url: string;
  state: string;
  verifier: string;
  /**
   * Repeated verbatim in the exchange: the token endpoint rejects a code whose
   * redirect_uri does not match the one it was issued against, so this is
   * carried rather than rebuilt (a rebuilt port is a different port).
   */
  redirectUri: string;
};

export function loginMode(attempt: LoginAttempt): LoginMode {
  return attempt.redirectUri === MANUAL_REDIRECT_URI ? "paste" : "browser";
}

export type TokenResponse = {
  accessToken: string;
  /** "" when the reply carries none: a refresh reissues, it does not re-identify. */
  refreshToken: string;
  expiresAt: number | null;
  organizationUuid: string;
  accountEmail: string;
};

export function authorizeUrl(challenge: string, state: string, redirectUri: string): string {
  const query = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return `${AUTHORIZE_URL}?${query.toString()}`;
}

/**
 * The URL the human opens to approve, and the secrets that complete it.
 * `state` is a parameter so the caller can start a loopback server listening
 * for that exact value first, and then build the URL that points at it.
 */
export function startLogin(
  redirectUri: string = MANUAL_REDIRECT_URI,
  state: string = newState(),
): LoginAttempt {
  const { verifier, challenge } = pkcePair();
  return { url: authorizeUrl(challenge, state, redirectUri), state, verifier, redirectUri };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Parse a token reply. Only `access_token` is required: a refresh reply
 * carries neither the organization nor the account, and demanding them would
 * reject a perfectly good renewal.
 */
export function readTokens(raw: string, now: number): TokenResponse {
  let body: Record<string, unknown>;
  try {
    body = record(JSON.parse(raw));
  } catch {
    throw new ClaudeLoginError("the token endpoint replied with something that is not JSON");
  }
  const access = text(body["access_token"]);
  if (access === "") throw new ClaudeLoginError("the token endpoint's reply has no access_token");
  const expires = body["expires_in"];
  return {
    accessToken: access,
    refreshToken: text(body["refresh_token"]),
    expiresAt: typeof expires === "number" ? now + expires * 1000 : null,
    organizationUuid: text(record(body["organization"])["uuid"]),
    accountEmail: text(record(body["account"])["email_address"]),
  };
}

async function postForm(
  fetchFn: Fetch,
  payload: Record<string, string>,
  now: number,
): Promise<TokenResponse> {
  // The token endpoint sits behind Cloudflare, which answers a default agent
  // with 403 error 1010, banned client. Presenting the shape of client the
  // official SDK does is what gets through: this header is load-bearing.
  const response = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": SDK_USER_AGENT,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await response.text();
  if (!response.ok) {
    // The body names the real reason (bad code, expired verifier); the status
    // alone drops it, and that reason is what the reader has to see.
    throw new ClaudeLoginError(
      `${response.status}: ${raw.slice(0, 300)}`,
      response.status === 400,
      oauthErrorOf(raw),
    );
  }
  return readTokens(raw, now);
}

/** Trade one authorization code for tokens, repeating the attempt's own redirect. */
export function exchangeCode(
  fetchFn: Fetch,
  code: string,
  attempt: LoginAttempt,
  now: number,
): Promise<TokenResponse> {
  return postForm(
    fetchFn,
    {
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: attempt.redirectUri,
      code_verifier: attempt.verifier,
      state: attempt.state,
    },
    now,
  );
}

/**
 * Exchange what the approval page showed, when the code came back by hand: it
 * hands out `code#state`, and the state names the attempt whose verifier
 * completes the exchange.
 */
export async function exchangePasted(
  fetchFn: Fetch,
  pasted: string,
  attempt: LoginAttempt,
  now: number,
): Promise<TokenResponse> {
  const [code = "", state = ""] = pasted.trim().split("#", 2);
  if (code === "") throw new ClaudeLoginError("no code supplied");
  if (state === "") {
    throw new ClaudeLoginError("paste the whole `code#state` value the approval page showed");
  }
  if (state !== attempt.state) {
    // Either this code was already exchanged, or a newer approval replaced the attempt.
    throw new ClaudeLoginError(
      "that code belongs to an approval that is no longer in progress: start a new one",
      true,
    );
  }
  return exchangeCode(fetchFn, code, attempt, now);
}

/** Trade a refresh token for a fresh pair. */
export function refreshTokens(
  fetchFn: Fetch,
  refreshToken: string,
  now: number,
): Promise<TokenResponse> {
  return postForm(
    fetchFn,
    { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refreshToken },
    now,
  );
}
