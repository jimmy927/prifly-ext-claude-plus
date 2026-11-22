import { afterEach, expect, test } from "bun:test";
import type { ExtensionModule, LimitsReading } from "@prifly/extension-api";
import * as extension from "../index";
import { AT_MOST_MS, EVERY_MS, nextDelay, parseLogins, UsagePoller } from "../poller";
import { clock } from "../rotator";
import type { LoginRead } from "../usage";
import { fakeRotationApi } from "./fake-rotation-api";
import { account } from "./fixtures";
import { cleanFolders, fakeAnthropic, folder, NOW } from "./folders";

afterEach(cleanFolders);

const READING: LimitsReading = { limits: [], readAt: 1, freeResets: null };
const GOOD: LoginRead = { kind: "read", reading: READING };
const BAD: LoginRead = { kind: "failed", error: "429", refused: false, signedOut: false };

function poller(options: { on?: boolean; answers?: Map<string, LoginRead> } = {}) {
  let clockNow = 1_000_000;
  const seen = { reads: [] as string[], reports: [] as string[], statuses: [] as string[] };
  const answers = options.answers ?? new Map<string, LoginRead>();
  const instance = new UsagePoller({
    enabled: () => options.on ?? true,
    logins: () => parseLogins("a@x=/dir/a\nb@x=/dir/b"),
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

test("the config folders setting is one email=folder per line", () => {
  expect(parseLogins("a@x = /one \n\nbad line\n=/nope\nb@x=\na@x=/again\nc@x=/c=d")).toEqual([
    { email: "a@x", configDir: "/one" },
    { email: "c@x", configDir: "/c=d" },
  ]);
  expect(parseLogins("")).toEqual([]);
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
  const fake = fakeRotationApi([account("a")]);
  fake.settings["pollUsage"] = true;
  fake.settings["configDirs"] = `a@example.com=${dir}`;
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
  expect(fake.statuses.at(-1)).toBe(
    `Auto-move is on. Nothing moved yet. · Last usage poll ${clock(fake.reports[0]?.reading.readAt ?? 0)}: read 1 of 1 logins`,
  );
});

test("activate with the setting off makes no call and reads no folder", async () => {
  const anthropic = fakeAnthropic("old-access");
  const fake = fakeRotationApi([account("a")]);
  fake.settings["pollUsage"] = false;
  fake.settings["configDirs"] = `a@example.com=${folder({ expiresAt: NOW - 1000 })}`;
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
  expect(fake.statuses.at(-1)).toBe("Auto-move is on. Nothing moved yet. · Usage polling is off");
});
