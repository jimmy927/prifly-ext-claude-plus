import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cliUserAgent,
  freeResetOf,
  NO_OAUTH,
  organizationRefusal,
  parseVersion,
  usageRefusal,
} from "../anthropic";
import { readLogin } from "../usage";
import {
  CLI_AGENT,
  cleanFolders,
  fakeAnthropic,
  folder,
  NOW,
  storedOauth,
  USAGE_BODY,
  usageDeps,
} from "./folders";

afterEach(cleanFolders);

const FREE = { left: 1, usableNow: true, endsAt: Date.parse("2026-10-22T16:00:00+00:00") };

test("a poll reads .credentials.json, sends the CLI User-Agent and parses limits and free resets", async () => {
  const fake = fakeAnthropic("old-access");
  const read = await readLogin(usageDeps(fake), folder(), NOW);
  expect(fake.calls).toHaveLength(1);
  const call = fake.calls[0];
  expect(call?.url).toBe("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1");
  expect(call?.headers.get("Authorization")).toBe("Bearer old-access");
  expect(call?.headers.get("User-Agent")).toBe(CLI_AGENT);
  expect(call?.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
  expect(read).toEqual({
    kind: "read",
    reading: {
      readAt: NOW,
      freeResets: FREE,
      limits: [
        {
          label: "5h",
          title: "5-hour session",
          windowMs: 5 * 3_600_000,
          usedPercent: 12,
          resetsAt: Date.parse("2026-10-22T16:00:00+00:00"),
        },
        {
          label: "7d",
          title: "Weekly, all models",
          windowMs: 168 * 3_600_000,
          usedPercent: 40,
          resetsAt: Date.parse("2026-10-25T16:00:00+00:00"),
        },
        {
          label: "7F",
          title: "Weekly, Fable only",
          windowMs: 168 * 3_600_000,
          usedPercent: 7,
          resetsAt: null,
        },
      ],
    },
  });
});

test("the User-Agent is the full CLI string, built from the CLI's version", () => {
  expect(cliUserAgent("2.1.287")).toBe("claude-cli/2.1.287 (external, cli)");
  expect(parseVersion("2.1.287 (Claude Code)\n")).toBe("2.1.287");
  expect(parseVersion("nothing")).toBeNull();
});

test("free resets sum the live grants and take the soonest-expiring one's dates", () => {
  expect(freeResetOf(USAGE_BODY)).toEqual(FREE);
  expect(freeResetOf({ limits: [], cedar_ember: null })).toBeNull();
  const spent = {
    cedar_ember: {
      grants: [
        { resets_left: 0, usable_now: false, ends_at: "2026-10-01T00:00:00+00:00" },
        { resets_left: 2, usable_now: false, ends_at: "2026-11-01T00:00:00+00:00" },
        { resets_left: 1, usable_now: true, ends_at: "2026-12-01T00:00:00+00:00" },
      ],
    },
  };
  expect(freeResetOf(spent)).toEqual({
    left: 3,
    usableNow: false,
    endsAt: Date.parse("2026-11-01T00:00:00+00:00"),
  });
});

test("a token that is expired is renewed first and the usage read with the new one", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ expiresAt: NOW - 1000 });
  const read = await readLogin(usageDeps(fake), dir, NOW);
  expect(read.kind).toBe("read");
  expect(fake.calls.map((call) => call.url.endsWith("/v1/oauth/token"))).toEqual([true, false]);
  expect(fake.calls[1]?.headers.get("Authorization")).toBe("Bearer new-access");
  expect((await storedOauth(dir))["accessToken"]).toBe("new-access");
});

test("a token answered 401 is renewed once and the read tried again", async () => {
  const fake = fakeAnthropic();
  const dir = folder();
  const read = await readLogin(usageDeps(fake), dir, NOW);
  expect(read.kind).toBe("read");
  expect(fake.calls.map((call) => call.url.endsWith("/v1/oauth/token"))).toEqual([
    false,
    true,
    false,
  ]);
  expect((await storedOauth(dir))["refreshToken"]).toBe("new-refresh");
});

test("a token still refused after its renewal is a failed read, not a loop", async () => {
  const fake = fakeAnthropic("never");
  const read = await readLogin(usageDeps(fake), folder(), NOW);
  expect(read).toEqual({
    kind: "failed",
    error: "the usage endpoint refused this login's token",
    refused: false,
    signedOut: false,
  });
  // usage, token, usage: no second renewal.
  expect(fake.calls).toHaveLength(3);
});

test("a refresh token the endpoint turns down (400) says to log in again", async () => {
  const fake = fakeAnthropic();
  fake.token = () => new Response("{}", { status: 400 });
  const read = await readLogin(usageDeps(fake), folder({ expiresAt: NOW - 1000 }), NOW);
  expect(read).toEqual({
    kind: "failed",
    error: "this login's refresh token is no longer accepted; log in to it again",
    refused: false,
    signedOut: false,
  });
});

test("an organization that allows no OAuth is a refusal of the login", async () => {
  const fake = fakeAnthropic("old-access");
  fake.usage = () =>
    Response.json(
      {
        error: { message: "OAuth authentication is currently not allowed for this organization." },
      },
      { status: 403 },
    );
  const read = await readLogin(usageDeps(fake), folder(), NOW);
  expect(read).toEqual({ kind: "failed", error: NO_OAUTH, refused: true, signedOut: false });
  expect(organizationRefusal('{"error":{"type":"permission_error"}}')).toBe("");
});

test("other refusals say why in words", async () => {
  const fake = fakeAnthropic("old-access");
  fake.usage = () => new Response("", { status: 429 });
  const read = await readLogin(usageDeps(fake), folder(), NOW);
  expect(read).toMatchObject({ kind: "failed", error: usageRefusal(429) });
  expect(usageRefusal(403)).toContain("may not read its usage");
  expect(usageRefusal(503)).toContain("down");
  expect(usageRefusal(404)).toBe("Limits not read: the usage service answered 404");
});

test("a folder with no login is signed out, and nothing is asked", async () => {
  const fake = fakeAnthropic();
  const read = await readLogin(usageDeps(fake), mkdtempSync(join(tmpdir(), "claude-plus-")), NOW);
  expect(read).toMatchObject({ kind: "failed", signedOut: true });
  expect(fake.calls).toEqual([]);
});

test("while Claude Code holds its lock an expired token is not renewed", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ expiresAt: NOW - 1000 });
  mkdirSync(join(dir, ".oauth_refresh.lock"));
  const read = await readLogin(usageDeps(fake), dir, NOW);
  expect(read).toMatchObject({
    kind: "failed",
    error: "Claude Code is renewing this login's token right now",
  });
  expect(fake.calls).toEqual([]);
  // The lock was Claude Code's: it is still there.
  expect(existsSync(join(dir, ".oauth_refresh.lock"))).toBe(true);
});

test("a lock older than a minute belongs to a dead process and is taken over", async () => {
  const fake = fakeAnthropic();
  const dir = folder({ expiresAt: NOW - 1000 });
  const lock = join(dir, ".oauth_refresh.lock");
  mkdirSync(lock);
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  const read = await readLogin(usageDeps(fake), dir, Date.now());
  expect(read.kind).toBe("read");
  expect(existsSync(lock)).toBe(false);
});
