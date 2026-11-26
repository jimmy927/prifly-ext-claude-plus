import { afterEach, expect, test } from "bun:test";
import type { ExtensionModule, LimitsReading } from "@prifly/extension-api";
import { FREE_RESETS_KEY } from "../freeResets";
import * as extension from "../index";
import { AT_MOST_MS, EVERY_MS, loginsOf, nextDelay, UsagePoller } from "../poller";
import { clock } from "../rotator";
import type { LoginRead } from "../usage";
import { fakeRotationApi } from "./fake-rotation-api";
import { account } from "./fixtures";
import { cleanFolders, fakeAnthropic, folder, NOW, USAGE_BODY } from "./folders";

afterEach(cleanFolders);

const READING: LimitsReading = { limits: [], readAt: 1 };
const GOOD: LoginRead = { kind: "read", reading: READING, freeReset: null };
const BAD: LoginRead = { kind: "failed", error: "429", refused: false, signedOut: false };

function poller(
  options: { on?: boolean; answers?: Map<string, LoginRead>; refusedB?: boolean } = {},
) {
  let clockNow = 1_000_000;
  const seen = { reads: [] as string[], reports: [] as string[], statuses: [] as string[] };
  const answers = options.answers ?? new Map<string, LoginRead>();
  const instance = new UsagePoller({
    enabled: () => options.on ?? true,
    logins: () => [
      { email: "a@x", configDir: "/dir/a", refused: false },
      { email: "b@x", configDir: "/dir/b", refused: options.refusedB ?? false },
    ],
    read: async (dir) => {
      seen.reads.push(dir);
      return answers.get(dir) ?? GOOD;
    },
    report: (email) => void seen.reports.push(email),
    status: (text) => void seen.statuses.push(text),
    log: () => undefined,
    now: () => clockNow,
  });
  const advance = (ms: number) => {
    clockNow += ms;
  };
  return { instance, seen, answers, advance };
}

test("the logins are this host's accounts that have a config folder", () => {
  const accounts = [
    account("here", { configDir: "/home/me/.claude" }),
    account("cloud", { configDir: null }),
    account("wsl", { machineId: "wsl-ubuntu-20.04", configDir: "/home/wsl/.claude" }),
    account("default@wsl-ubuntu-20.04", { machineId: "wsl-ubuntu-20.04", configDir: null }),
    account("again", { email: "here@example.com", configDir: "/other" }),
    account("refused", { configDir: "/home/me/r", refused: true }),
  ];
  expect(loginsOf(accounts)).toEqual([
    { email: "here@example.com", configDir: "/home/me/.claude", refused: false },
    { email: "refused@example.com", configDir: "/home/me/r", refused: true },
  ]);
});

test("a refused login is still read, but only every half hour", async () => {
  const { instance, seen, advance } = poller({ refusedB: true });
  await instance.poll();
  advance(EVERY_MS);
  await instance.poll();
  expect(seen.reads).toEqual(["/dir/a", "/dir/b", "/dir/a"]);
  advance(AT_MOST_MS);
  await instance.poll();
  expect(seen.reads.slice(3)).toEqual(["/dir/a", "/dir/b"]);
});

test("a poll reads every login, reports each, and the status says when and how many", async () => {
  const { instance, seen } = poller();
  await instance.poll();
  expect(seen.reads).toEqual(["/dir/a", "/dir/b"]);
  expect(seen.reports).toEqual(["a@x", "b@x"]);
  expect(seen.statuses.at(-1)).toBe(`Last usage poll ${clock(1_000_000)}: read 2 of 2 logins`);
});

test("a failed read is not reported and the login is asked again later, doubling to half an hour", async () => {
  const { instance, seen, answers, advance } = poller();
  answers.set("/dir/b", BAD);
  await instance.poll();
  expect(seen.reports).toEqual(["a@x"]);
  expect(seen.statuses.at(-1)).toContain("read 1 of 2 logins");
  // Five minutes on a is due again; b waits ten.
  advance(EVERY_MS);
  await instance.poll();
  expect(seen.reads).toEqual(["/dir/a", "/dir/b", "/dir/a"]);
  advance(EVERY_MS);
  await instance.poll();
  expect(seen.reads.slice(3)).toEqual(["/dir/a", "/dir/b"]);
  expect([0, 1, 2, 3, 4, 5].map(nextDelay)).toEqual([
    EVERY_MS,
    2 * EVERY_MS,
    4 * EVERY_MS,
    AT_MOST_MS,
    AT_MOST_MS,
    AT_MOST_MS,
  ]);
});

test("a login that reads again goes back to five minutes", async () => {
  const { instance, seen, answers, advance } = poller();
  answers.set("/dir/b", BAD);
  await instance.poll();
  advance(2 * EVERY_MS);
  answers.delete("/dir/b");
  await instance.poll();
  advance(EVERY_MS);
  await instance.poll();
  expect(seen.reads.filter((dir) => dir === "/dir/b")).toHaveLength(3);
});

test("with the setting off nothing is read and the status says so", async () => {
  const { instance, seen } = poller({ on: false });
  await instance.poll();
  expect(seen.reads).toEqual([]);
  expect(seen.reports).toEqual([]);
  expect(seen.statuses.at(-1)).toBe("Usage polling is off");
});

/** Wait for something the first poll does, which starts with spawning `claude --version`. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 300 && !done(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// The module as the host runs it: settings, fetch and the credential files are real here,
// the network is a fake fetch, and the folder is a temp one.
const module: ExtensionModule = extension;

test("activate polls the listed folder once, reports it, and shows the poll beside the rotation status", async () => {
  const anthropic = fakeAnthropic("old-access");
  const dir = folder();
  const fake = fakeRotationApi([account("a", { configDir: dir })]);
  fake.settings["pollUsage"] = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    anthropic.fetch(url, init)) as unknown as typeof fetch;
  let stop: (() => void) | undefined;
  try {
    stop = (await module.activate(fake.api)) ?? undefined;
    await until(() => fake.reports.length > 0);
  } finally {
    globalThis.fetch = realFetch;
    stop?.();
  }
  expect(fake.reports.map((report) => report.email)).toEqual(["a@example.com"]);
  expect(fake.reports[0]?.reading.limits).toHaveLength(3);
  // The cloud part's own words (no "session-source" on this fake) follow the rotation's and the poll's.
  expect(fake.statuses.at(-1)).toStartWith(
    `Auto-move is on. Nothing moved yet. · Last usage poll ${clock(fake.reports[0]?.reading.readAt ?? 0)}: read 1 of 1 logins · Cloud sessions need`,
  );
});

test("activate with the setting off makes no call and reads no folder", async () => {
  const anthropic = fakeAnthropic("old-access");
  const fake = fakeRotationApi([account("a", { configDir: folder({ expiresAt: NOW - 1000 }) })]);
  fake.settings["pollUsage"] = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    anthropic.fetch(url, init)) as unknown as typeof fetch;
  let stop: (() => void) | undefined;
  try {
    stop = (await module.activate(fake.api)) ?? undefined;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.fetch = realFetch;
    stop?.();
  }
  // Neither the usage read nor the renewal of the expired token.
  expect(anthropic.calls).toEqual([]);
  expect(fake.reports).toEqual([]);
  expect(fake.statuses.at(-1)).toStartWith(
    "Auto-move is on. Nothing moved yet. · Usage polling is off · Cloud sessions need",
  );
  // No item with polling off.
  expect(fake.shown.every((items) => items.length === 0)).toBe(true);
});

test("a poll hands each good read's free resets on, and says the round is done even when a read failed", async () => {
  const free = { left: 1, usableNow: true, endsAt: 5 };
  const seen = { free: [] as [string, unknown][], rounds: 0 };
  const instance = new UsagePoller({
    enabled: () => true,
    logins: () => [
      { email: "a@x", configDir: "/dir/a", refused: false },
      { email: "b@x", configDir: "/dir/b", refused: false },
    ],
    read: async (dir) => (dir === "/dir/a" ? { ...GOOD, freeReset: free } : BAD),
    report: () => undefined,
    freeReset: (email, value) => void seen.free.push([email, value]),
    roundDone: () => void seen.rounds++,
    status: () => undefined,
    log: () => undefined,
  });
  await instance.poll();
  expect(seen.free).toEqual([["a@x", free]]);
  expect(seen.rounds).toBe(1);
});

test("activate shows the free resets as a status-bar item after the poll, and clears it on stop", async () => {
  const anthropic = fakeAnthropic("old-access");
  const endsAt = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
  anthropic.usage = () =>
    Response.json({
      ...USAGE_BODY,
      cedar_ember: { grants: [{ resets_left: 1, usable_now: true, ends_at: endsAt }] },
    });
  const fake = fakeRotationApi([account("a", { configDir: folder() })]);
  fake.settings["pollUsage"] = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    anthropic.fetch(url, init)) as unknown as typeof fetch;
  let stop: (() => void) | undefined;
  try {
    stop = (await module.activate(fake.api)) ?? undefined;
    await until(() => fake.shown.some((items) => items.length > 0));
  } finally {
    globalThis.fetch = realFetch;
  }
  const item = fake.shown.findLast((items) => items.length > 0)?.[0];
  expect(item?.key).toBe(FREE_RESETS_KEY);
  expect(item?.label).toStartWith("↺ a: 1 free reset · ends ");
  expect(item?.details[0]).toStartWith("a@example.com: 1 free reset left, usable now, ends ");
  expect(item?.details[0]).toMatch(/CES?T$/);
  stop?.();
  expect(fake.shown.at(-1)).toEqual([]);
});
