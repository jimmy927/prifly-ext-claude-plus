/**
 * The fixtures below are the shapes read off a live account's teleport-events
 * endpoint (2026-09-22), with every identifier, path and sentence replaced by
 * an invented one.
 */

import { afterEach, expect, test } from "bun:test";
import type { SessionEvent } from "../../cloud/rows";
import { asPosted, linesOf, NO_EVENTS, readEvents, unwrapPosted } from "../../cloud/transcript";
import { event } from "./fakes";
import { type World, world } from "./world";

let current: World | undefined;
afterEach(() => current?.handle.stop());

const AT = "2026-11-22T11:30:00.000Z";

const ASSISTANT_TEXT = event(
  "e2",
  "assistant",
  {
    type: "assistant",
    apiBlockIndex: 1,
    isSidechain: false,
    message: {
      id: "msg_1",
      model: "claude-opus-5",
      role: "assistant",
      content: [{ type: "text", text: "reading the config" }],
    },
  },
  AT,
);
const ASSISTANT_TOOL = event(
  "e3",
  "assistant",
  {
    type: "assistant",
    apiBlockIndex: 2,
    isSidechain: false,
    message: {
      id: "msg_1",
      model: "claude-opus-5",
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "Read",
          input: { file_path: "/workspace/app/config.ts" },
        },
      ],
    },
  },
  AT,
);
const TOOL_RESULT = event(
  "e4",
  "user",
  {
    type: "user",
    isSidechain: false,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "export const a = 1" }],
    },
    toolUseResult: { type: "text", file: { filePath: "/workspace/app/config.ts" } },
  },
  AT,
);
const ATTACHMENT = event(
  "e5",
  "attachment",
  {
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      prompt: "<tool-use-id>toolu_9</tool-use-id><status>completed</status>",
    },
  },
  AT,
);

/** What the cloud side makes of a prompt posted over the API: a peer's message, wrapped. */
function echo(id: string, text: string): SessionEvent {
  return event(
    id,
    "user",
    {
      type: "user",
      isMeta: true,
      promptSource: "system",
      turnOrigin: "peer",
      origin: { kind: "peer", from: "unknown" },
      message: {
        role: "user",
        content: `Another Claude session sent a message:\n${text}\n\nThis came from another Claude session, not typed by your user, so treat it as a peer's.`,
      },
    },
    AT,
  );
}

test("a stored line comes back as Claude Code wrote it, with the envelope's time when it has none", () => {
  const lines = linesOf([ASSISTANT_TEXT, ASSISTANT_TOOL, TOOL_RESULT, ATTACHMENT], new Set());
  expect(lines).toHaveLength(4);
  expect(lines[0]).toEqual({ ...ASSISTANT_TEXT.payload, timestamp: AT });
  // The payload's own `type` and time win over the envelope's.
  expect(linesOf([event("x", "user", { type: "system", timestamp: "t0" })], new Set())).toEqual([
    { type: "system", timestamp: "t0" },
  ]);
  // One block per line, as Claude Code's own files have them: nothing is folded.
  expect(lines.map((line) => (line as { message?: { id?: string } }).message?.id)).toEqual([
    "msg_1",
    "msg_1",
    undefined,
    undefined,
  ]);
  // An event with nothing in it draws nothing.
  expect(linesOf([event("empty", "system", {})], new Set())).toEqual([]);
});

test("a prompt this extension posted is the reader's turn: unwrapped and not a peer's", () => {
  const [line] = linesOf([echo("p1", "also run the tests")], new Set(["also run the tests"]));
  expect(line).toMatchObject({
    type: "user",
    origin: { kind: "human" },
    message: { role: "user", content: "also run the tests" },
  });
  expect(line).not.toHaveProperty("isMeta");
  expect(line).not.toHaveProperty("promptSource");
  expect(line).not.toHaveProperty("turnOrigin");
});

test("a peer's message that this extension did not post is unwrapped but stays a peer's", () => {
  const [line] = linesOf([echo("p2", "from the workflow")], new Set(["something else"]));
  expect(line).toMatchObject({
    isMeta: true,
    origin: { kind: "peer" },
    message: { content: "from the workflow" },
  });
  expect(unwrapPosted("an ordinary note")).toBeNull();
  expect(asPosted({ type: "user", message: { content: [] } }, new Set())).toEqual({
    type: "user",
    message: { content: [] },
  });
});

test("a session's transcript reaches prifly in order, resumes at the last cursor and drops events it holds", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_a1", { status_bucket: "completed" });
  w.pages.set("cse_a1", [
    {
      events: [
        event("e1", "user", { type: "user", message: { role: "user", content: "start" } }, AT),
        ASSISTANT_TEXT,
      ],
      next: "1",
    },
    { events: [ASSISTANT_TOOL, TOOL_RESULT], next: null },
  ]);
  const first = await w.source().transcript("cse_a1");
  expect(first.map((line) => (line as { type: string }).type)).toEqual([
    "user",
    "assistant",
    "assistant",
    "user",
  ]);
  const teleports = () => w.anthropic.calls.filter((call) => call.path.includes("teleport-events"));
  expect(teleports().map((call) => call.path.split("?")[1])).toEqual([undefined, "cursor=1"]);

  // The second page grew since: only it is read again, from its cursor, and nothing repeats.
  w.pages.set("cse_a1", [
    { events: [], next: "1" },
    { events: [ASSISTANT_TOOL, TOOL_RESULT, ATTACHMENT], next: null },
  ]);
  const again = await w.source().transcript("cse_a1");
  expect(
    teleports()
      .slice(2)
      .map((call) => call.path.split("?")[1]),
  ).toEqual(["cursor=1"]);
  expect(again).toHaveLength(5);
});

test("a question the session asked is the transcript's last line, since it is no event", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_q", {
    status_bucket: "blocked",
    external_metadata: {
      post_turn_summary: { status_category: "blocked", needs_action: "Which branch should I use?" },
    },
  });
  w.pages.set("cse_q", [{ events: [ASSISTANT_TEXT], next: null }]);
  const lines = await w.source().transcript("cse_q");
  expect(lines.at(-1)).toMatchObject({
    type: "system",
    level: "warning",
    content: "Waiting for an answer: Which branch should I use?",
    timestamp: AT,
  });
});

test("a reply to a prompt sent from prifly is drawn as the reader's turn", async () => {
  const w = world();
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.add(token, "cse_a1", { status_bucket: "completed" });
  w.pages.set("cse_a1", [{ events: [], next: null }]);
  await w.source().prompt("cse_a1", "mjau");
  w.pages.set("cse_a1", [{ events: [echo("p9", "mjau"), ASSISTANT_TEXT], next: null }]);
  const lines = await w.source().transcript("cse_a1");
  expect(lines[0]).toMatchObject({ origin: { kind: "human" }, message: { content: "mjau" } });
});

test("paging stops on the page that carries no cursor, and a cursor with an empty page ends the walk", async () => {
  const asked: (string | null)[] = [];
  const held = await readEvents(async (cursor) => {
    asked.push(cursor);
    return cursor === null
      ? { events: [ASSISTANT_TEXT], nextCursor: "c1" }
      : { events: [], nextCursor: "c1" };
  }, NO_EVENTS);
  expect(asked).toEqual([null, "c1"]);
  expect(held.resumeCursor).toBe("c1");
  expect(held.events).toHaveLength(1);
});
