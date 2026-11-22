import { afterEach, expect, test } from "bun:test";
import { type Follow, keepFollowing, restarted } from "../../cloud/follow";
import type { TurnMarks } from "../../cloud/transcript";
import { event } from "./fakes";
import { type World, world } from "./world";

let current: World | undefined;
afterEach(() => current?.handle.stop());

const turn = (over: Partial<TurnMarks> = {}): TurnMarks => ({
  working: false,
  answeredAt: 0,
  lastPromptAt: 0,
  prompts: 0,
  events: 0,
  ...over,
});
const NOW = 1_000_000;
const follow = (over: Partial<Follow> = {}): Follow => ({
  expectPrompts: null,
  awaitReply: false,
  until: NOW + 60_000,
  ...over,
});

/** Let the follow loop run until `done` holds, or fail. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i += 1) await Bun.sleep(1);
  expect(done()).toBe(true);
}

const assistant = (id: string) =>
  event(id, "assistant", {
    type: "assistant",
    message: { id: `m${id}`, content: [{ type: "text", text: id }] },
  });

test("a working session is followed, prifly is told as it moves, and the poll stops once the turn is over", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_w", { status_bucket: "working", last_event_at: "2026-11-22T11:59:30Z" });
  w.pages.set("cse_w", [{ events: [assistant("e1")], next: null }]);

  // Opening it reads it, and a working session starts the poll.
  expect(await w.source().transcript("cse_w")).toHaveLength(1);
  expect(w.handle.sessions.following("cse_w")).toBe(true);
  await until(() => w.fake.changed.includes("cse_w"));

  // A new event while it works: told again.
  const before = w.fake.changed.filter((id) => id === "cse_w").length;
  w.pages.set("cse_w", [{ events: [assistant("e1"), assistant("e2")], next: null }]);
  await until(() => w.fake.changed.filter((id) => id === "cse_w").length > before);
  expect(w.handle.sessions.following("cse_w")).toBe(true);

  // The turn ends: one last change is told, then the loop ends and asks no more.
  const owned = w.rows.get("cse_w");
  if (owned !== undefined) owned.row.status_bucket = "completed";
  const told = w.fake.changed.filter((id) => id === "cse_w").length;
  await until(() => !w.handle.sessions.following("cse_w"));
  expect(w.fake.changed.filter((id) => id === "cse_w").length).toBe(told + 1);
  const reads = w.anthropic.calls.length;
  await Bun.sleep(20);
  expect(w.anthropic.calls).toHaveLength(reads);
});

test("a session that is not working is not followed", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_i", { status_bucket: "completed" });
  w.pages.set("cse_i", [{ events: [assistant("e1")], next: null }]);
  await w.source().transcript("cse_i");
  expect(w.handle.sessions.following("cse_i")).toBe(false);
  expect(w.fake.changed).toEqual([]);
});

test("a prompt is followed until the reply to it is seen", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_p", { status_bucket: "completed" });
  w.pages.set("cse_p", [{ events: [], next: null }]);
  await w.source().transcript("cse_p");
  await w.source().prompt("cse_p", "go");
  expect(w.handle.sessions.following("cse_p")).toBe(true);
  // The echo is there but no answer yet: still following.
  const echo = event(
    "p1",
    "user",
    {
      type: "user",
      origin: { kind: "peer" },
      message: {
        role: "user",
        content:
          "Another Claude session sent a message:\ngo\n\nThis came from another Claude session",
      },
    },
    "2026-11-22T12:00:01Z",
  );
  w.pages.set("cse_p", [{ events: [echo], next: null }]);
  await Bun.sleep(10);
  expect(w.handle.sessions.following("cse_p")).toBe(true);
  // The answer arrives, later than the prompt: the poll ends.
  const answer = event(
    "a1",
    "assistant",
    { type: "assistant", message: { id: "m", content: [] } },
    "2026-11-22T12:00:09Z",
  );
  w.pages.set("cse_p", [{ events: [echo, answer], next: null }]);
  await until(() => !w.handle.sessions.following("cse_p"));
});

test("the rules: a turn keeps it going; a reply to the last prompt ends it; the deadline ends anything", () => {
  expect(keepFollowing(follow(), turn({ working: true }), NOW)).toBe(true);
  expect(keepFollowing(follow(), turn(), NOW)).toBe(false);
  const waiting = follow({ awaitReply: true, expectPrompts: 2 });
  // Posted, but its echo is not there yet.
  expect(keepFollowing(waiting, turn({ prompts: 1 }), NOW)).toBe(true);
  // An answer to an earlier prompt is not the reply to the last one.
  expect(keepFollowing(waiting, turn({ prompts: 2, answeredAt: 5, lastPromptAt: 9 }), NOW)).toBe(
    true,
  );
  expect(keepFollowing(waiting, turn({ prompts: 2, answeredAt: 10, lastPromptAt: 9 }), NOW)).toBe(
    false,
  );
  expect(keepFollowing(follow({ until: NOW }), turn({ working: true }), NOW)).toBe(false);
});

test("a second prompt before the first is answered expects both echoes", () => {
  const first = restarted(undefined, { promptsBefore: 3 }, NOW);
  expect(first).toMatchObject({ expectPrompts: 4, awaitReply: true });
  expect(restarted(first, { promptsBefore: 4 }, NOW + 1)).toMatchObject({ expectPrompts: 5 });
  expect(restarted(undefined, { promptsBefore: null }, NOW).expectPrompts).toBeNull();
});
