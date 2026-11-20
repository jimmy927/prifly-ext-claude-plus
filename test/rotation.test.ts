import { expect, test } from "bun:test";
import type { ExtensionSession } from "@prifly/extension-api";
import {
  accountsOn,
  choicesFor,
  limitApplies,
  mostRoom,
  moveChoices,
  rankByRoom,
  roomOf,
  waitsToMove,
} from "../rotation";
import { account, limit } from "./fixtures";

test("the account whose fullest limit is lowest has the most room", () => {
  const accounts = [
    account("a", { five: 70 }),
    account("b", { five: 20 }),
    account("c", { five: 50 }),
  ];
  expect(mostRoom(accounts)?.account.id).toBe("b");
});

test("a tie on the fullest limit goes to the lower weekly one", () => {
  const accounts = [account("a", { five: 40, week: 40 }), account("b", { five: 40, week: 10 })];
  expect(rankByRoom(accounts).map((room) => room.account.id)).toEqual(["b", "a"]);
});

test("an account not read yet is never picked", () => {
  const unread = account("unread", { readAt: null });
  expect(roomOf(unread, null)).toBeNull();
  expect(mostRoom([unread, account("read", { five: 60 })])?.account.id).toBe("read");
  expect(mostRoom([unread])).toBeNull();
});

test("a refused login is skipped up front, however much room it shows", () => {
  const refused = account("refused", { five: 1, refused: true });
  const accounts = [refused, account("fine", { five: 50 })];
  expect(roomOf(refused, null)).toBeNull();
  expect(moveChoices(accounts)).toEqual(["fine"]);
  expect(mostRoom([refused])).toBeNull();
});

test("a cloud-only login (its id is its email) is never picked: no session runs on it", () => {
  const cloud = { ...account("a"), id: "a@example.com", email: "a@example.com" };
  expect(mostRoom([cloud, account("local", { five: 90 })])?.account.id).toBe("local");
});

test("an account with every limit under 80 percent has room, one at 80 does not", () => {
  expect(roomOf(account("a", { five: 79 }), null)?.hasRoom).toBe(true);
  expect(roomOf(account("a", { five: 80 }), null)?.hasRoom).toBe(false);
});

test("with no account having room, the least full one not spent wins, a spent one last", () => {
  const accounts = [
    account("spent", { five: 100, resetsAt: 5_000 }),
    account("busy", { five: 95 }),
    account("busier", { five: 99 }),
  ];
  expect(rankByRoom(accounts).map((room) => room.account.id)).toEqual(["busy", "busier", "spent"]);
});

test("when all are spent, the one that opens soonest comes first", () => {
  const accounts = [
    account("late", { five: 100, resetsAt: 9_000 }),
    account("soon", { five: 100, resetsAt: 2_000 }),
  ];
  expect(mostRoom(accounts)?.account.id).toBe("soon");
});

test("model matching: a model-scoped weekly limit counts only for its model", () => {
  const fable = limit("7F", 95, null, "Weekly, Fable only");
  expect(limitApplies(fable, "claude-fable-5")).toBe(true);
  expect(limitApplies(fable, "claude-sonnet-5")).toBe(false);
  expect(limitApplies(fable, null)).toBe(true);
  const accounts = [account("a", { five: 10, extra: [fable] }), account("b", { five: 30 })];
  expect(mostRoom(accounts, { model: "claude-sonnet-5" })?.account.id).toBe("a");
  expect(mostRoom(accounts, { model: "claude-fable-5" })?.account.id).toBe("b");
  expect(mostRoom(accounts, { model: null })?.account.id).toBe("b");
});

test("the account a session leaves is excluded, only accounts with room are choices", () => {
  const accounts = [
    account("a", { five: 5 }),
    account("b", { five: 50 }),
    account("full", { five: 90 }),
  ];
  expect(moveChoices(accounts, { exclude: ["a"] })).toEqual(["b"]);
});

test("machine matching: only the logins of the session's machine, null being this host", () => {
  const accounts = [
    account("here", { five: 50 }),
    account("default@wsl", { five: 5, machineId: "wsl", email: "d@x.com" }),
    account("wsl-login", { five: 30, machineId: "wsl" }),
  ];
  expect(accountsOn(accounts, null).map((a) => a.id)).toEqual(["here"]);
  expect(accountsOn(accounts, "wsl").map((a) => a.id)).toEqual(["default@wsl", "wsl-login"]);
  expect(moveChoices(accounts, { machine: "wsl" })).toEqual(["default@wsl", "wsl-login"]);
  expect(moveChoices(accounts, { machine: null })).toEqual(["here"]);
});

const session = (id: string, extra: Partial<ExtensionSession> = {}): ExtensionSession => ({
  id,
  title: id,
  cwd: "/x",
  state: "waiting",
  ...extra,
});
const waits = { kind: "session", resetsAt: 9_000, since: 1, auto: true };

test("a session waiting at a limit is found through limitWait, however long ago it stopped", () => {
  const accounts = [account("a", { five: 100 }), account("b", { five: 20 })];
  const sessions = [
    session("long-ago", { accountId: "a", limitWait: { ...waits, since: 1 } }),
    session("working", { accountId: "a" }),
  ];
  expect(waitsToMove(sessions, accounts)).toEqual([{ sessionId: "long-ago", choices: ["b"] }]);
});

test("a wait the reader opted out of (auto off) stays; one being moved is skipped", () => {
  const accounts = [account("a", { five: 100 }), account("b", { five: 20 })];
  const sessions = [
    session("opted-out", { accountId: "a", limitWait: { ...waits, auto: false } }),
    session("moving", { accountId: "a", limitWait: waits }),
  ];
  expect(waitsToMove(sessions, accounts, new Set(["moving"]))).toEqual([]);
});

test("each waiting session leaves its own account, on its own machine, by its own model", () => {
  const fable = limit("7F", 95, null, "Weekly, Fable only");
  const accounts = [
    account("a", { five: 100 }),
    account("b", { five: 20, extra: [fable] }),
    account("c", { five: 40 }),
    account("default@wsl", { five: 10, machineId: "wsl" }),
  ];
  const sessions = [
    session("on-b", { accountId: "b", limitWait: waits }),
    session("fable", { accountId: "a", model: "claude-fable-5", limitWait: waits }),
    session("sonnet", { accountId: "a", model: "claude-sonnet-5", limitWait: waits }),
    session("on-wsl", { accountId: "a", machine: "wsl", limitWait: waits }),
  ];
  expect(waitsToMove(sessions, accounts)).toEqual([
    { sessionId: "on-b", choices: ["c"] },
    { sessionId: "fable", choices: ["c"] },
    { sessionId: "sonnet", choices: ["b", "c"] },
    { sessionId: "on-wsl", choices: ["default@wsl"] },
  ]);
});

test("waiting sessions with no account having room stay", () => {
  const accounts = [account("a", { five: 100 }), account("b", { five: 85 })];
  expect(waitsToMove([session("s", { accountId: "a", limitWait: waits })], accounts)).toEqual([]);
});

test("choicesFor falls back to the account a hit names when the session has none", () => {
  const accounts = [account("a", { five: 5 }), account("b", { five: 50 })];
  expect(choicesFor({}, accounts, "a")).toEqual(["b"]);
  expect(choicesFor({ accountId: "b" }, accounts, "a")).toEqual(["a"]);
});
