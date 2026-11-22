import { afterEach, expect, test } from "bun:test";
import { CloudApiError } from "../../cloud/rows";
import { cloudLogins, refusalOf } from "../../cloud/usage";
import { json } from "./fakes";
import { USAGE_BODY, type World, world } from "./world";

let current: World | undefined;
afterEach(() => current?.handle.stop());

const usageCalls = (w: World) =>
  w.anthropic.calls.filter((call) => call.path.startsWith("/api/oauth/usage"));

test("each cloud login is read with its own token and reported under its own email", async () => {
  const w = world();
  current = w;
  const a = await w.connect("a@example.com", "a");
  const b = await w.connect("b@example.com", "b");
  w.usage.set(a, USAGE_BODY);
  w.usage.set(b, {
    limits: [{ kind: "session", percent: 90, resets_at: "2026-11-22T14:00:00+00:00" }],
  });
  await w.handle.usage.poll();

  expect(w.fake.reports.map((report) => report.email).sort()).toEqual([
    "a@example.com",
    "b@example.com",
  ]);
  const byEmail = (email: string) =>
    w.fake.reports.find((report) => report.email === email)?.reading;
  expect(byEmail("a@example.com")?.limits).toEqual([
    {
      label: "5h",
      title: "5-hour session",
      windowMs: 5 * 3_600_000,
      usedPercent: 30,
      resetsAt: Date.parse("2026-11-22T16:00:00+00:00"),
    },
    {
      label: "7d",
      title: "Weekly, all models",
      windowMs: 168 * 3_600_000,
      usedPercent: 55,
      resetsAt: Date.parse("2026-11-25T16:00:00+00:00"),
    },
  ]);
  expect(byEmail("b@example.com")?.limits.map((limit) => limit.usedPercent)).toEqual([90]);
  expect(byEmail("a@example.com")?.readAt).toBe(w.env.now());
  // The call is the CLI's /usage: its beta, its query, its User-Agent, and the org of the account.
  const call = usageCalls(w).find((each) => each.token === a);
  expect(call?.url).toContain("?cedar_ember=1&skip_spend=1");
  expect(call?.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
  expect(call?.headers.get("User-Agent")).toBe("claude-cli/2.1.0 (external, cli)");
  expect(call?.headers.get("x-organization-uuid")).toBe("org-a@example.com");
  expect(w.parts.usage.at(-1)).toStartWith("Cloud: Last usage poll");
});

test("a cloud login with a local login of the same email is not asked: its bars come from the CLI's poll", async () => {
  const w = world();
  current = w;
  const twin = await w.connect("LOCAL@example.com", "l");
  const other = await w.connect("b@example.com", "b");
  w.usage.set(twin, USAGE_BODY);
  w.usage.set(other, USAGE_BODY);
  await w.handle.usage.poll();
  expect(w.fake.reports.map((report) => report.email)).toEqual(["b@example.com"]);
  expect(usageCalls(w).map((call) => call.token)).toEqual([other]);
});

test("with the poll setting off nothing is read", async () => {
  const w = world({ settings: { pollUsage: false } });
  current = w;
  await w.connect("a@example.com", "a");
  await w.handle.usage.poll();
  expect(usageCalls(w)).toEqual([]);
  expect(w.fake.reports).toEqual([]);
});

test("a refused login is said, not reported, and a 429 waits out its own family only", async () => {
  const w = world();
  current = w;
  const a = await w.connect("a@example.com", "a");
  w.usage.set(a, json({ error: "oauth_not_allowed_for_organization" }, 403));
  await w.handle.usage.poll();
  expect(w.fake.reports).toEqual([]);
  expect(w.fake.logs).toContain("usage_failed");

  // The same account's usage family is in a 429's wait, but its sessions API is not.
  const limited = world();
  current = limited;
  const token = await limited.connect("a@example.com", "a");
  limited.usage.set(token, json({ error: "slow down" }, 429, { "Retry-After": "3600" }));
  await limited.handle.usage.poll();
  expect(usageCalls(limited)).toHaveLength(1);
  // The poller's own wait (10 min) is over, the server's (an hour) is not: nothing is asked.
  limited.env.clock.now += 11 * 60_000;
  await limited.handle.usage.poll();
  expect(usageCalls(limited)).toHaveLength(1);
  limited.add(token, "cse_a1", { status_bucket: "working", last_event_at: "2026-11-22T11:59:00Z" });
  expect((await limited.source().list()).map((each) => each.id)).toEqual(["cse_a1"]);
});

test("the cloud logins to poll: those with an email and no local twin", () => {
  const base = {
    organizationUuid: "",
    token: "t",
    refreshToken: "",
    expiresAt: null,
    environmentId: "",
  };
  const logins = cloudLogins(
    [
      { ...base, id: "1", accountEmail: "a@example.com", needsSignInAt: null },
      { ...base, id: "2", accountEmail: "", needsSignInAt: null },
      { ...base, id: "3", accountEmail: "c@example.com", needsSignInAt: 5 },
    ],
    [],
  );
  expect(logins).toEqual([
    { email: "a@example.com", configDir: "1", refused: false },
    { email: "c@example.com", configDir: "3", refused: true },
  ]);
  expect(refusalOf(new CloudApiError(403, "oauth_not_allowed"))).toContain("does not allow OAuth");
  expect(refusalOf(new CloudApiError(500, "boom"))).toBe("");
});
