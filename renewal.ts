/**
 * Renewing a config folder's CLI token when no Claude Code is there to do it.
 *
 * The CLI renews its access token (about eight hours) only on its own next
 * request, so a login no session has used since it expired has no usage bars
 * until one does. This renews it the way another Claude Code on the same
 * folder would, which is the situation the CLI is built for (several
 * terminals on one `~/.claude`):
 *
 * - it takes the CLI's own lock, `<dir>/.oauth_refresh.lock` (a directory,
 *   proper-lockfile, stale after 60 s), and its older one `<dir>.lock`; while
 *   either is held, a Claude Code is renewing and nothing is posted;
 * - inside the lock it reads the file again, and a token someone renewed in
 *   the meantime is used rather than renewed twice;
 * - it posts what the CLI posts (the stored scopes included), and writes back
 *   only if the stored refresh token is still the one it spent.
 *
 * A Claude Code that is running holds the old pair in memory; on its next
 * renewal it takes the same lock, reads the file and finds the new pair.
 */

import { mkdirSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Fetch, postRefresh, REFRESH_MARGIN_MS, type RefreshReply } from "./anthropic";
import type { CredentialIO, CredentialsFile } from "./credentials";

const LOCK_NAME = ".oauth_refresh.lock";
/** The CLI's own `stale`: a lock this old belongs to a process that died holding it. */
const STALE_MS = 60_000;

/** What `claudeAiOauth` holds; every other key in it is kept as it is. */
type StoredOauth = Record<string, unknown> & {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  scopes: string[];
};

export function oauthOf(file: CredentialsFile): StoredOauth {
  const raw = (
    typeof file.claudeAiOauth === "object" && file.claudeAiOauth !== null ? file.claudeAiOauth : {}
  ) as Record<string, unknown>;
  return {
    ...raw,
    accessToken: typeof raw["accessToken"] === "string" ? raw["accessToken"] : "",
    refreshToken: typeof raw["refreshToken"] === "string" ? raw["refreshToken"] : "",
    expiresAt: typeof raw["expiresAt"] === "number" ? raw["expiresAt"] : null,
    scopes: Array.isArray(raw["scopes"])
      ? raw["scopes"].filter((scope) => typeof scope === "string")
      : [],
  };
}

/** True when the token is gone or about to be: the CLI renews on the same margin. */
export function expiresSoon(expiresAt: number | null, now: number): boolean {
  return expiresAt !== null && expiresAt - now < REFRESH_MARGIN_MS;
}

/** Take one lock directory, clearing it first if its holder died; false while someone holds it. */
function takeLock(path: string, now: number): boolean {
  try {
    mkdirSync(path);
    return true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  if (now - statSync(path).mtimeMs < STALE_MS) return false;
  rmdirSync(path);
  mkdirSync(path);
  return true;
}

/** Both of the CLI's locks, or neither; the release, or null while Claude Code is renewing. */
function lockFolder(configDir: string, now: number): (() => void) | null {
  const current = join(configDir, LOCK_NAME);
  const legacy = `${configDir}.lock`;
  if (!takeLock(current, now)) return null;
  if (!takeLock(legacy, now)) {
    rmdirSync(current);
    return null;
  }
  return () => {
    rmdirSync(legacy);
    rmdirSync(current);
  };
}

/**
 * The renewed pair written back beside everything else in the file, unless
 * another process renewed with the same refresh token first, whose pair then
 * stays (the CLI's own rule).
 */
async function writeBack(
  io: CredentialIO,
  configDir: string,
  spent: string,
  reply: RefreshReply,
  now: number,
): Promise<void> {
  const { file, source } = await io.read(configDir);
  const stored = oauthOf(file);
  if (stored.refreshToken !== spent) return;
  const renewed: StoredOauth = {
    ...stored,
    accessToken: reply.accessToken,
    refreshToken: reply.refreshToken ?? spent,
    expiresAt: now + reply.expiresIn * 1000,
    ...(reply.refreshTokenExpiresIn !== null && {
      refreshTokenExpiresAt: now + reply.refreshTokenExpiresIn * 1000,
    }),
    ...(reply.scope !== null && { scopes: reply.scope.split(" ").filter(Boolean) }),
  };
  await io.write(configDir, { ...file, claudeAiOauth: renewed }, source);
}

export type RenewDeps = { fetch: Fetch; io: CredentialIO };

/**
 * A live access token for this folder, in place of `refused` (expired, or
 * answered 401): the stored one if someone renewed it while the lock was
 * being taken, else a renewed one, written back.
 */
export async function renewCliToken(
  deps: RenewDeps,
  configDir: string,
  refused: string,
  now: number,
): Promise<string> {
  const release = lockFolder(configDir, now);
  if (release === null) throw new Error("Claude Code is renewing this login's token right now");
  try {
    const stored = oauthOf((await deps.io.read(configDir)).file);
    if (stored.accessToken !== refused && !expiresSoon(stored.expiresAt, now)) {
      return stored.accessToken;
    }
    if (stored.refreshToken === "") throw new Error("This login has no refresh token");
    const reply = await postRefresh(deps.fetch, stored.refreshToken, stored.scopes);
    await writeBack(deps.io, configDir, stored.refreshToken, reply, now);
    return reply.accessToken;
  } finally {
    release();
  }
}
