import { expect, test } from "bun:test";
import {
  isAccountRefusal,
  limitApplies,
  mostRoom,
  moveChoices,
  REFUSAL_MS,
  Refusals,
  rankByRoom,
  roomOf,
  stillWaiting,
  type WaitingSession,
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
  // "a" reports 40 as its fullest limit, "b" too: weekly decides.
  expect(rankByRoom(accounts).map((room) => room.account.id)).toEqual(["b", "a"]);
});

test("an account not read yet is never picked", () => {
  const accounts = [account("unread", { readAt: null }), account("read", { five: 60 })];
  expect(roomOf(accounts[0] ?? account("x"), null)).toBeNull();
  expect(mostRoom(accounts)?.account.id).toBe("read");
  expect(mostRoom([account("unread", { readAt: null })])).toBeNull();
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

test("a model-scoped weekly limit counts only for its model, and for every limit when the model is unknown", () => {
  const fable = limit("7F", 95, null, "Weekly, Fable only");
  expect(limitApplies(fable, "claude-fable-5")).toBe(true);
  expect(limitApplies(fable, "claude-sonnet-5")).toBe(false);
  expect(limitApplies(fable, null)).toBe(true);
  const accounts = [account("a", { five: 10, extra: [fable] }), account("b", { five: 30 })];
  expect(mostRoom(accounts, { model: "claude-sonnet-5" })?.account.id).toBe("a");
  expect(mostRoom(accounts, { model: null })?.account.id).toBe("b");
});

test("the account a session leaves is excluded", () => {
  const accounts = [account("a", { five: 5 }), account("b", { five: 50 })];
  expect(moveChoices(accounts, { exclude: ["a"] })).toEqual(["b"]);
});

test("only accounts with room are move choices", () => {
  const accounts = [account("full", { five: 90 }), account("open", { five: 10 })];
  expect(moveChoices(accounts)).toEqual(["open"]);
  expect(moveChoices([account("full", { five: 90 })])).toEqual([]);
});

test("an account the host refused for this session is skipped", () => {
  const accounts = [account("refused", { five: 1 }), account("fine", { five: 50 })];
  expect(moveChoices(accounts, { unusable: (id) => id === "refused" })).toEqual(["fine"]);
});

const wait = (
  sessionId: string,
  accountId: string,
  machine: string | null = null,
): WaitingSession => ({
  sessionId,
  accountId,
  machine,
  hitAt: 1,
});

test("waiting sessions move when another account has room, each leaving its own account", () => {
  const accounts = [account("a", { five: 100, resetsAt: 9_000 }), account("b", { five: 20 })];
  const plans = waitsToMove([wait("s1", "a"), wait("s2", "b")], accounts);
  // s2 waits on "b", the only one with room: nowhere to go.
  expect(plans).toEqual([{ sessionId: "s1", choices: ["b"] }]);
});

test("waiting sessions with no account having room stay", () => {
  const accounts = [account("a", { five: 100 }), account("b", { five: 85 })];
  expect(waitsToMove([wait("s1", "a")], accounts)).toEqual([]);
});

test("waiting sessions already being moved are skipped", () => {
  const accounts = [account("a", { five: 100 }), account("b", { five: 20 })];
  expect(waitsToMove([wait("s1", "a")], accounts, { skip: new Set(["s1"]) })).toEqual([]);
});

test("machine matching: a login refused on one machine still serves a session on another", () => {
  const accounts = [
    account("a", { five: 100 }),
    account("b", { five: 10 }),
    account("c", { five: 30 }),
  ];
  let now = 0;
  const refusals = new Refusals(() => now);
  refusals.note("wsl", "b");
  const unusable = (machine: string | null, id: string) => refusals.has(machine, id);
  const plans = waitsToMove([wait("on-wsl", "a", "wsl"), wait("here", "a", null)], accounts, {
    unusable,
  });
  expect(plans).toEqual([
    { sessionId: "on-wsl", choices: ["c"] },
    { sessionId: "here", choices: ["b", "c"] },
  ]);
  // The reader may fix the login: it is tried again after a while.
  now = REFUSAL_MS + 1;
  expect(refusals.has("wsl", "b")).toBe(false);
});

test("the host's refusals of a login are told from refusals that hold for every account", () => {
  expect(isAccountRefusal("Huboten is not logged in on WSL, where this session runs.")).toBe(true);
  expect(isAccountRefusal("Huboten needs logging in again on this machine — nothing moved.")).toBe(
    true,
  );
  expect(isAccountRefusal("That account is not known here any more.")).toBe(true);
  expect(isAccountRefusal("The session ended before it could move.")).toBe(false);
  expect(isAccountRefusal(undefined)).toBe(false);
});

test("a session still waits unless it works again, ended or is gone", () => {
  expect(stillWaiting("waiting")).toBe(true);
  expect(stillWaiting("idle")).toBe(true);
  expect(stillWaiting("working")).toBe(false);
  expect(stillWaiting("ended")).toBe(false);
  expect(stillWaiting(null)).toBe(false);
});
