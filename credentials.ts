/**
 * Where a config folder's CLI login is stored, read and written back.
 *
 * Linux and Windows keep it in `<dir>/.credentials.json`. A Mac keeps it in
 * the login Keychain, as a generic password the CLI names
 * `Claude Code-credentials` for `~/.claude` and
 * `Claude Code-credentials-<first 8 hex of sha256(dir)>` for another folder,
 * under the user's name, and writes the file only when the Keychain refuses
 * it. So on a Mac the Keychain is read first and the file is the fallback; a
 * renewed token goes back where it came from.
 */

import { createHash } from "node:crypto";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const SECURITY = "/usr/bin/security";
/** `security`'s exit code for "The specified item could not be found in the keychain." */
const ITEM_NOT_FOUND = 44;

export type CredentialsFile = Record<string, unknown> & { claudeAiOauth?: unknown };

/** Where one read found the login, so a write goes back to the same place. */
export type CredentialsSource = "keychain" | "file";

export type StoredCredentials = {
  readonly file: CredentialsFile;
  readonly source: CredentialsSource;
};

/** Runs `/usr/bin/security`; handed in so a test needs no Keychain. */
export type SecurityRunner = (
  args: readonly string[],
  stdin?: string,
) => Promise<{ code: number; out: string }>;

/** A folder Claude Code was never signed in to, told apart from a login that could not be read. */
export class NotSignedInError extends Error {
  constructor(configDir: string) {
    super(`Not signed in: Claude Code has no login in ${configDir}`);
    this.name = "NotSignedInError";
  }
}

/** The Keychain service the CLI keeps `configDir`'s login under. */
export function keychainService(configDir: string, home: string = homedir()): string {
  if (configDir === join(home, ".claude")) return "Claude Code-credentials";
  const hash = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

/** `security -w` prints a password as hex when it holds a byte it will not print as text. */
export function keychainText(printed: string): string {
  const text = printed.trim();
  if (text.startsWith("{") || !/^(?:[0-9a-f]{2})+$/i.test(text)) return text;
  return Buffer.from(text, "hex").toString("utf8");
}

const runSecurity: SecurityRunner = async (args, stdin) => {
  const child = Bun.spawn([SECURITY, ...args], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, out };
};

function keychainAccount(): string {
  return process.env["USER"] ?? userInfo().username;
}

function credentialsPath(configDir: string): string {
  return join(configDir, ".credentials.json");
}

/** Reads and writes logins; `platform` and `security` are handed in for tests. */
export type CredentialIO = {
  read(configDir: string): Promise<StoredCredentials>;
  write(configDir: string, file: CredentialsFile, source: CredentialsSource): Promise<void>;
};

export function credentialIO(
  platform: NodeJS.Platform = process.platform,
  security: SecurityRunner = runSecurity,
): CredentialIO {
  async function readKeychain(configDir: string): Promise<CredentialsFile | null> {
    const service = keychainService(configDir);
    const args = ["find-generic-password", "-a", keychainAccount(), "-s", service, "-w"];
    const { code, out } = await security(args);
    if (code === ITEM_NOT_FOUND) return null;
    if (code !== 0) {
      throw new Error(`the Keychain refused to read "${service}" (security exited ${code})`);
    }
    return JSON.parse(keychainText(out)) as CredentialsFile;
  }

  /** Through `security -i` on stdin, hex-encoded, so the token never shows in a process list. */
  async function writeKeychain(configDir: string, file: CredentialsFile): Promise<void> {
    const hex = Buffer.from(JSON.stringify(file), "utf8").toString("hex");
    const service = keychainService(configDir);
    const command = `add-generic-password -U -a "${keychainAccount()}" -s "${service}" -X "${hex}"\n`;
    const { code } = await security(["-i"], command);
    if (code !== 0) {
      throw new Error(`the Keychain refused to save "${service}" (security exited ${code})`);
    }
  }

  return {
    async read(configDir) {
      if (platform === "darwin") {
        const file = await readKeychain(configDir);
        if (file !== null) return { file, source: "keychain" };
      }
      let text: string;
      try {
        text = await readFile(credentialsPath(configDir), "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          throw new NotSignedInError(configDir);
        }
        throw error;
      }
      return { file: JSON.parse(text) as CredentialsFile, source: "file" };
    },
    async write(configDir, file, source) {
      if (source === "keychain") return writeKeychain(configDir, file);
      const path = credentialsPath(configDir);
      // Written whole beside the file, owner-only, then renamed over it: a reader never sees half.
      const temp = `${path}.claude-plus-${process.pid}`;
      writeFileSync(temp, JSON.stringify(file), { mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, path);
    },
  };
}
