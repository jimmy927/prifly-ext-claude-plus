/**
 * One login's plan limits, read from `api/oauth/usage` with the CLI's own
 * access token from the config folder (`credentials.ts`), the same call the
 * CLI's `/usage` makes. A token that has expired, or is answered 401, is
 * renewed first (`renewal.ts`) so an idle login does not go without bars.
 * Every network call goes through `deps.fetch`.
 */

import type { LimitsReading } from "@prifly/extension-api";
import {
  askUsage,
  type Fetch,
  freeResetOf,
  limitsOf,
  organizationRefusal,
  usageRefusal,
} from "./anthropic";
import { type CredentialIO, NotSignedInError } from "./credentials";
import type { FreeReset } from "./freeResets";
import { expiresSoon, oauthOf, renewCliToken } from "./renewal";

/**
 * A read: the reading to report and the free resets beside it (the host's
 * reading has no room for them), or why there is none right now.
 */
export type LoginRead =
  | { kind: "read"; reading: LimitsReading; freeReset: FreeReset | null }
  | { kind: "failed"; error: string; refused: boolean; signedOut: boolean };

export type UsageDeps = {
  fetch: Fetch;
  io: CredentialIO;
  /** The `User-Agent` for the usage call; `claude-cli/<version> (external, cli)`. */
  userAgent: () => Promise<string>;
};

function failed(error: string, flags: { refused?: boolean; signedOut?: boolean } = {}): LoginRead {
  return {
    kind: "failed",
    error,
    refused: flags.refused ?? false,
    signedOut: flags.signedOut ?? false,
  };
}

/** The answer of a usage call as a read, or why it is none. */
async function answered(response: Response, now: number): Promise<LoginRead> {
  if (response.status === 401) return failed("the usage endpoint refused this login's token");
  if (response.status === 403) {
    const refused = organizationRefusal(await response.text());
    if (refused !== "") return failed(refused, { refused: true });
  }
  if (!response.ok) return failed(usageRefusal(response.status));
  const body: unknown = await response.json();
  return {
    kind: "read",
    reading: { limits: limitsOf(body), readAt: now },
    freeReset: freeResetOf(body),
  };
}

async function readToken(deps: UsageDeps, configDir: string, now: number): Promise<LoginRead> {
  const stored = oauthOf((await deps.io.read(configDir)).file);
  if (stored.accessToken === "") return failed("This login has no access token");
  const expired = expiresSoon(stored.expiresAt, now);
  const token = expired
    ? await renewCliToken(deps, configDir, stored.accessToken, now)
    : stored.accessToken;
  const userAgent = await deps.userAgent();
  const response = await askUsage(deps.fetch, token, userAgent);
  if (response.status === 401 && !expired) {
    // Once per read: the stored token was revoked or rotated under it.
    const renewed = await renewCliToken(deps, configDir, token, now);
    return answered(await askUsage(deps.fetch, renewed, userAgent), now);
  }
  return answered(response, now);
}

/** One config folder's plan limits. Never throws: a failure is a `failed` read. */
export async function readLogin(
  deps: UsageDeps,
  configDir: string,
  now: number = Date.now(),
): Promise<LoginRead> {
  try {
    return await readToken(deps, configDir, now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failed(message, { signedOut: error instanceof NotSignedInError });
  }
}
