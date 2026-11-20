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

const ACCOUNTS = [
  account("hot", { five: 100, resetsAt: 9_000, label: "hot" }),
  account("huboten.odi", { five: 20, week: 30, label: "huboten.odi" }),
  account("other", { five: 60, week: 10, label: "other" }),
];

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
  fake.sessions.set("s1", { title: "fix the bug" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([{ sessionId: "s1", accountId: "huboten.odi" }]);
  expect(fake.statuses.at(-1)).toBe(`Moved 'fix the bug' to huboten.odi at ${clock(Date.now())}`);
});

test("with auto-move off a limit hit does nothing", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.settings["autoMove"] = false;
  await activated(fake);
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
  expect(fake.statuses.at(-1)).toBe("Auto-move is off");
});

test("a hit moves nothing when no other account has room", async () => {
  const fake = await activated(
    fakeRotationApi([ACCOUNTS[0] ?? account("x"), account("full", { five: 90 })]),
  );
  fake.sessions.set("s1", { title: "t" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
  expect(fake.statuses.at(-1)).toContain("no account has room");
});

test("an account the host refuses is passed over for the next one", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.answers.set("huboten.odi", {
    ok: false,
    reason: "huboten is not logged in on WSL, where this session runs.",
  });
  await activated(fake);
  fake.sessions.set("s1", { title: "t", machine: "wsl" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves.map((move) => move.accountId)).toEqual(["huboten.odi", "other"]);
  expect(fake.statuses.at(-1)).toContain("to other at");
});

test("a refusal that holds for every account stops at the first", async () => {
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

test("the chooser stays registered with auto-move off: it is the reader's own pick", async () => {
  const fake = fakeRotationApi(ACCOUNTS);
  fake.settings["autoMove"] = false;
  await activated(fake);
  expect(await fake.chooser()?.choose("/repo")).toBe("huboten.odi");
});

test("a session that waited with no room moves at a poll once an account has room", async () => {
  const fake = await activated(
    fakeRotationApi([ACCOUNTS[0] ?? account("x"), account("full", { five: 90 })]),
  );
  fake.sessions.set("s1", { title: "waiter", state: "waiting" });
  await fake.hit(hit("s1", "hot"));
  expect(fake.moves).toEqual([]);
  expect(fake.documents.get("waiting")).toHaveLength(1);
  // The other account resets; the poll's timer is what the extension set.
  fake.accounts = [ACCOUNTS[0] ?? account("x"), account("full", { five: 5 })];
  await pollOnce();
  expect(fake.moves).toEqual([{ sessionId: "s1", accountId: "full" }]);
  expect(fake.documents.get("waiting")).toEqual([]);
});

test("a waiting session that works again is not moved", async () => {
  const fake = await activated(
    fakeRotationApi([ACCOUNTS[0] ?? account("x"), account("full", { five: 90 })]),
  );
  fake.sessions.set("s1", { title: "waiter", state: "waiting" });
  await fake.hit(hit("s1", "hot"));
  fake.sessions.set("s1", { title: "waiter", state: "working" });
  fake.accounts = [ACCOUNTS[0] ?? account("x"), account("full", { five: 5 })];
  await pollOnce();
  expect(fake.moves).toEqual([]);
});

test("a prifly without the linked APIs gets a status line and nothing else", async () => {
  const fake = await activated(fakeRotationApi(ACCOUNTS, false));
  expect(fake.statuses.at(-1)).toContain("linked checkout");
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
