import { afterEach, expect, test } from "bun:test";
import type { ExtensionModule } from "@prifly/extension-api";
import * as extension from "../index";
import { CHOOSER_LABEL } from "../index";
import { clock, POLL_MS } from "../rotator";
import { type FakeRotationApi, fakeRotationApi } from "./fake-rotation-api";
import { account } from "./fixtures";

// The module is what prifly imports: it must fit the contract as a whole.
const module: ExtensionModule = extension;

let stop: (() => void) | undefined;
afterEach(() => stop?.());

const HOT = account("hot", { five: 100, resetsAt: 9_000, label: "hot" });
const ACCOUNTS = [
  HOT,
  account("huboten.odi", { five: 20, week: 30, label: "huboten.odi" }),
  account("other", { five: 60, week: 10, label: "other" }),
];
const WAITS = { kind: "session", resetsAt: 9_000, since: 1, auto: true };

async function activated(fake: FakeRotationApi) {
  stop = (await module.activate(fake.api)) ?? undefined;
  return fake;
}

const hit = (sessionId: string, accountId: string) => ({
  sessionId,
  accountId,
  kind: "session" as const,
  resetsAt: 9_000,
});

test("a limit hit continues the session on the account with the most room", async () => {
  const fake = await activated(fakeRotationApi(ACCOUNTS));
  fake.sessions.set("s1", { title: "fix the bug", accountId: "hot" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([{ sessionId: "s1", accountId: "huboten.odi" }]);
  expect(fake.statuses.at(-1)).toStartWith(
    `Moved 'fix the bug' to huboten.odi at ${clock(Date.now())}`,
  );
});

test("with auto-move off a limit hit does nothing", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.settings["autoMove"] = false;
  await activated(fake);
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
  expect(fake.statuses.at(-1)).toStartWith("Auto-move is off");
});

test("a hit moves nothing when no other account has room", async () => {
  const fake = await activated(fakeRotationApi([HOT, account("full", { five: 90 })]));
  fake.sessions.set("s1", { title: "t", accountId: "hot" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
  expect(fake.statuses.at(-1)).toContain("no account has room");
});

test("a hit on a wait the reader opted out of moves nothing", async () => {
  const fake = await activated(fakeRotationApi(ACCOUNTS));
  fake.sessions.set("s1", { title: "t", accountId: "hot", limitWait: { ...WAITS, auto: false } });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
});

test("a refused login and another machine's login are never asked", async () => {
  const fake = fakeRotationApi([
    HOT,
    account("refused", { five: 1, refused: true }),
    account("default@wsl", { five: 1, machineId: "wsl" }),
    account("fine", { five: 50 }),
  ]);
  await activated(fake);
  fake.sessions.set("s1", { title: "t", accountId: "hot", model: "claude-sonnet-5" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves.map((move) => move.accountId)).toEqual(["fine"]);
});

test("a session on a neighbouring machine moves to that machine's login", async () => {
  const fake = fakeRotationApi([
    account("here", { five: 1 }),
    account("default@wsl", { five: 30, machineId: "wsl" }),
    account("wsl-two", { five: 10, machineId: "wsl" }),
  ]);
  await activated(fake);
  fake.sessions.set("s1", { title: "t", accountId: "default@wsl", machine: "wsl" });
  await fake.hit(hit("s1", "default@wsl"));
  expect(fake.moves).toEqual([{ sessionId: "s1", accountId: "wsl-two" }]);
});

test("a failed move is said in the status line", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.answers.set("huboten.odi", { ok: false, reason: "The session ended before it could move." });
  await activated(fake);
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toHaveLength(1);
  expect(fake.statuses.at(-1)).toContain("The session ended before it could move.");
});

test("the chooser answers the account with the most room", async () => {
  const fake = await activated(fakeRotationApi(ACCOUNTS));
  const chooser = fake.chooser();
  expect(chooser?.label).toBe(CHOOSER_LABEL);
  expect(await chooser?.choose("/repo")).toBe("huboten.odi");
  fake.accounts = [account("only", { readAt: null })];
  expect(await chooser?.choose("/repo")).toBeNull();
});

test("the chooser answers this host's logins only", async () => {
  const fake = await activated(
    fakeRotationApi([
      account("here", { five: 50 }),
      account("default@wsl", { five: 1, machineId: "wsl" }),
    ]),
  );
  expect(await fake.chooser()?.choose("/repo")).toBe("here");
});

test("the chooser stays registered with auto-move off: it is the reader's own pick", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.settings["autoMove"] = false;
  await activated(fake);
  expect(await fake.chooser()?.choose("/repo")).toBe("huboten.odi");
});

test("a session already waiting when the extension loaded moves at a poll once an account has room", async () => {
  const fake = fakeRotationApi([HOT, account("full", { five: 90 })]);
  fake.sessions.set("old", { title: "waiter", accountId: "hot", limitWait: WAITS });
  await activated(fake);
  await pollOnce();
  expect(fake.moves).toEqual([]);
  fake.accounts = [HOT, account("full", { five: 5 })];
  await pollOnce();
  expect(fake.moves).toEqual([{ sessionId: "old", accountId: "full" }]);
});

test("a session that works again, or whose wait the reader opted out of, is not moved", async () => {
  const fake = fakeRotationApi([HOT, account("full", { five: 5 })]);
  fake.sessions.set("worked", { title: "w", accountId: "hot" });
  fake.sessions.set("opted-out", {
    title: "o",
    accountId: "hot",
    limitWait: { ...WAITS, auto: false },
  });
  await activated(fake);
  await pollOnce();
  expect(fake.moves).toEqual([]);
});

test("with auto-move off the poll does nothing", async () => {
  const fake = fakeRotationApi([HOT, account("full", { five: 5 })]);
  fake.settings["autoMove"] = false;
  fake.sessions.set("old", { title: "waiter", accountId: "hot", limitWait: WAITS });
  await activated(fake);
  await pollOnce();
  expect(fake.moves).toEqual([]);
});

test("a prifly without the linked APIs gets a status line and nothing else", async () => {
  const fake = await activated(fakeRotationApi(ACCOUNTS, false));
  expect(fake.statuses.at(-1)).toContain("linked");
  expect(fake.chooser()).toBeNull();
});

test("without the rotation-facts feature it only says so", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  (fake.api as { features?: readonly string[] }).features = ["status"];
  await activated(fake);
  expect(fake.statuses.at(-1)).toContain("rotation-facts");
  expect(fake.chooser()).toBeNull();
});

/** Runs the extension's own poll timer once, as the clock would. */
async function pollOnce(): Promise<void> {
  const timers = pending;
  expect(timers.length).toBeGreaterThan(0);
  await timers[timers.length - 1]?.();
}

// Capture the interval the extension sets, so a test runs its poll without waiting a minute.
const pending: (() => Promise<void> | void)[] = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => unknown, ms?: number) => {
  if (ms === POLL_MS) {
    pending.push(async () => {
      fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return 0 as unknown as ReturnType<typeof setInterval>;
  }
  return realSetInterval(fn, ms);
}) as typeof setInterval;
