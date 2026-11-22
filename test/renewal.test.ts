import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SDK_USER_AGENT } from "../anthropic";
import { credentialIO, keychainService, keychainText } from "../credentials";
import { renewCliToken } from "../renewal";
import { cleanFolders, fakeAnthropic, folder, NOW, storedOauth } from "./folders";

afterEach(cleanFolders);

const io = credentialIO("linux");

test("renewal posts grant_type=refresh_token with the SDK User-Agent and writes the pair back", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ expiresAt: NOW - 1000, subscriptionType: "max" });
  const token = await renewCliToken({ fetch: fake.fetch, io }, dir, "old-access", NOW);
  expect(token).toBe("new-access");
  const [call] = fake.calls;
  expect(call?.method).toBe("POST");
  expect(call?.url).toBe("https://platform.claude.com/v1/oauth/token");
  expect(call?.headers.get("User-Agent")).toBe(SDK_USER_AGENT);
  expect(call?.body).toEqual({
    grant_type: "refresh_token",
    refresh_token: "old-refresh",
    client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    scope: "user:inference user:profile",
  });
  expect(await storedOauth(dir)).toEqual({
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresAt: NOW + 28_800_000,
    refreshTokenExpiresAt: NOW + 2_592_000_000,
    scopes: ["user:inference", "user:profile"],
    subscriptionType: "max",
  });
  // The rest of the file survives, owner-only, no temp file left, both locks released.
  const file = (await Bun.file(join(dir, ".credentials.json")).json()) as { mcpOAuth: unknown };
  expect(file.mcpOAuth).toEqual({ kept: true });
  expect(statSync(join(dir, ".credentials.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual([".credentials.json"]);
  expect(existsSync(`${dir}.lock`)).toBe(false);
});

test("a token someone renewed while the lock was being taken is used, not renewed twice", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ accessToken: "someone-elses", expiresAt: NOW + 3_600_000 });
  const token = await renewCliToken({ fetch: fake.fetch, io }, dir, "old-access", NOW);
  expect(token).toBe("someone-elses");
  expect(fake.calls).toEqual([]);
});

test("a pair another process wrote with the same refresh token first stays", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ expiresAt: NOW - 1000 });
  // The renewal is in flight when the CLI writes its own pair.
  const slow = fake.token;
  fake.token = () => {
    const file = { claudeAiOauth: { accessToken: "cli", refreshToken: "cli-refresh", scopes: [] } };
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify(file));
    return slow();
  };
  await renewCliToken({ fetch: fake.fetch, io }, dir, "old-access", NOW);
  expect((await storedOauth(dir))["accessToken"]).toBe("cli");
});

test("a login with no refresh token is not posted", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ refreshToken: "", expiresAt: NOW - 1000 });
  await expect(renewCliToken({ fetch: fake.fetch, io }, dir, "old-access", NOW)).rejects.toThrow(
    "no refresh token",
  );
  expect(fake.calls).toEqual([]);
  expect(existsSync(join(dir, ".oauth_refresh.lock"))).toBe(false);
});

test("a Mac reads the Keychain first and writes the renewed pair back to it", async () => {
  const fake = fakeAnthropic();
  const dir = folder();
  const calls: { args: readonly string[]; stdin: string | undefined }[] = [];
  const stored = {
    claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: NOW - 1 },
  };
  const mac = credentialIO("darwin", async (args, stdin) => {
    calls.push({ args, stdin });
    return args[0] === "find-generic-password"
      ? { code: 0, out: Buffer.from(JSON.stringify(stored)).toString("hex") }
      : { code: 0, out: "" };
  });
  await renewCliToken({ fetch: fake.fetch, io: mac }, dir, "old-access", NOW);
  expect(calls[0]?.args).toContain(keychainService(dir));
  const written = calls.find((call) => call.args[0] === "-i");
  expect(written?.stdin).toContain(`-s "${keychainService(dir)}"`);
  // The file the Keychain did not own is untouched.
  expect((await storedOauth(dir))["accessToken"]).toBe("old-access");
});

test("the Keychain service is the CLI's name for a folder, and hex output is decoded", () => {
  expect(keychainService("/home/me/.claude", "/home/me")).toBe("Claude Code-credentials");
  expect(keychainService("/x")).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  expect(keychainText(Buffer.from('{"a":1}é').toString("hex"))).toBe('{"a":1}é');
  expect(keychainText('{"a":1}\n')).toBe('{"a":1}');
});
