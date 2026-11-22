/**
 * A cloud session's transcript, as the Claude Code lines prifly draws.
 *
 * The teleport events' payloads ARE Claude Code's stored-transcript lines
 * (`type`, `message`, `isMeta`, `toolUseResult`), wrapped in an API envelope
 * (`event_id`, `event_type`, `created_at`). A session source answers with the
 * lines themselves, so prifly's own reader draws them as it draws a local
 * file: what is left to do here is reading the events cheaply, and putting the
 * reader's own prompts back as the reader's turns.
 *
 * Reading is kept cheap because a cloud transcript is a paginated read over
 * HTTP: every event a session has emitted is held per session, and a re-read
 * asks the API only for the pages after the last one already read. That works
 * because a cursor is replayable, so the cursor that produced the final page
 * is where to resume; that page is read again (it may have grown) and events
 * already held are dropped by `event_id`.
 */

import type { CloudAuth } from "./accounts";
import { pendingPermission, pendingQuestionText } from "./permission";
import { fieldsOf, type SessionEvent, type SessionRow } from "./rows";
import type { SessionApi } from "./session-api";

/** One page of events, however it was obtained. */
export type PageReader = (cursor: string | null) => Promise<{
  events: SessionEvent[];
  nextCursor: string | null;
}>;

export type CachedEvents = {
  events: SessionEvent[];
  seen: Set<string>;
  /** The cursor that returned the last page; null means the first page. */
  resumeCursor: string | null;
};

export const NO_EVENTS: CachedEvents = { events: [], seen: new Set(), resumeCursor: null };

/**
 * Every event of a session, resuming from what is already held. Stops on the
 * two conditions the API offers, both of them: no cursor, or a page with
 * nothing in it. A cursor that answered an empty page is not the end of the
 * transcript, it is where the next one will start, so it stays as the resume
 * point.
 */
export async function readEvents(
  readPage: PageReader,
  held: CachedEvents = NO_EVENTS,
): Promise<CachedEvents> {
  const events = [...held.events];
  const seen = new Set(held.seen);
  let cursor = held.resumeCursor;
  for (;;) {
    const page = await readPage(cursor);
    for (const event of page.events) {
      // An event with no id cannot be recognised on a re-read; it is kept
      // rather than dropped, because a missing row is the worse failure.
      if (event.event_id !== "" && seen.has(event.event_id)) continue;
      if (event.event_id !== "") seen.add(event.event_id);
      events.push(event);
    }
    // `cursor` is what produced the page we just read, which is where the next read starts.
    if (page.nextCursor === null || page.events.length === 0) break;
    if (page.nextCursor === cursor) break; // a cursor that does not advance
    cursor = page.nextCursor;
  }
  return { events, seen, resumeCursor: cursor };
}

/**
 * The prompts this extension posted to cloud sessions, and how their echo is
 * read. A prompt posted to `/v1/code/sessions/<id>/events` does not come back
 * as the reader's turn: the cloud side hands it to Claude as a message from a
 * peer (`origin: { kind: "peer" }`, `promptSource: "system"`, `isMeta`) with
 * its text wrapped:
 *
 *     Another Claude session sent a message:
 *     <what was posted>
 *
 *     This came from another Claude session, not typed by your user, ...
 *
 * Only what this extension itself posted is the reader's, so that is what it
 * keeps.
 */
const HEAD = "Another Claude session sent a message:\n";
const TRAILER = "\n\nThis came from another Claude session";
/** Per session, the most recent kept: an echo older than these is long drawn and settled. */
const KEEP_PER_SESSION = 100;

/** The text that was posted, out of the wrapper the cloud side put around it; null for any other text. */
export function unwrapPosted(text: string): string | null {
  if (!text.startsWith(HEAD)) return null;
  const inner = text.slice(HEAD.length);
  const end = inner.lastIndexOf(TRAILER);
  return (end === -1 ? inner : inner.slice(0, end)).trim();
}

function peerKind(payload: Record<string, unknown>): boolean {
  return fieldsOf(payload["origin"])["kind"] === "peer";
}

/**
 * A user event's payload as prifly should read it: a posted prompt with its
 * wrapper taken off, and, when this extension posted exactly that, as the
 * reader's own turn. Every other payload is handed back as it came.
 */
export function asPosted(
  payload: Record<string, unknown>,
  mine: ReadonlySet<string>,
): Record<string, unknown> {
  const message = fieldsOf(payload["message"]);
  const content = message["content"];
  if (!peerKind(payload) || typeof content !== "string") return payload;
  const inner = unwrapPosted(content);
  if (inner === null) return payload;
  const unwrapped: Record<string, unknown> = {
    ...payload,
    message: { ...message, content: inner },
  };
  if (!mine.has(inner)) return unwrapped;
  // The reader's, so read as a person's: without the three marks that made it a peer's.
  const { promptSource: _source, turnOrigin: _turn, isMeta: _meta, ...rest } = unwrapped;
  return { ...rest, origin: { kind: "human" } };
}

/**
 * A prompt posted over the API, as this extension posts them: a user event
 * marked a peer's whose content is a bare string. A tool result is a list of
 * blocks; the harness's own string notes carry no peer mark.
 */
function isPrompt(event: SessionEvent): boolean {
  return (
    event.event_type === "user" &&
    peerKind(event.payload) &&
    typeof fieldsOf(event.payload["message"])["content"] === "string"
  );
}

function createdAt(event: SessionEvent | undefined): number {
  const at = event === undefined ? Number.NaN : Date.parse(event.created_at);
  return Number.isNaN(at) ? 0 : at;
}

/** Where a session's turn is, for following it while it works (`follow.ts`). */
export type TurnMarks = {
  /** The control plane says a turn is running; it can go stale (`state.ts`). */
  working: boolean;
  /** When Claude last wrote anything, on the server's clock; 0 for never. */
  answeredAt: number;
  /** When the last prompt arrived, on the same clock; 0 for never. */
  lastPromptAt: number;
  /** How many prompts it holds. */
  prompts: number;
  /** How many events there are: a change in it is something new to draw. */
  events: number;
};

export function eventMarks(events: readonly SessionEvent[]): Omit<TurnMarks, "working"> {
  return {
    answeredAt: createdAt(events.findLast((event) => event.event_type === "assistant")),
    lastPromptAt: createdAt(events.findLast(isPrompt)),
    prompts: events.filter(isPrompt).length,
    events: events.length,
  };
}

/** The events as Claude Code's stored lines: one per event, in order. */
export function linesOf(events: readonly SessionEvent[], mine: ReadonlySet<string>): unknown[] {
  return events
    .filter((event) => Object.keys(event.payload).length > 0)
    .map((event) => {
      const payload = event.event_type === "user" ? asPosted(event.payload, mine) : event.payload;
      // A stored line has its type and time; the envelope has them when the payload does not.
      return {
        type: event.event_type,
        ...(event.created_at === "" ? {} : { timestamp: event.created_at }),
        ...payload,
      };
    });
}

/**
 * The question the session is waiting on, as the last line of the transcript.
 * It is not an event and never reaches the transcript on its own: the session
 * says what it needs in its turn summary and then stops. Without this the row
 * says "waiting" and the transcript ends on whatever the session was doing.
 */
function pendingNotice(lines: unknown[], question: string): unknown[] {
  if (question === "") return lines;
  const last = fieldsOf(lines.at(-1));
  return [
    ...lines,
    {
      type: "system",
      subtype: "informational",
      level: "warning",
      content: `Waiting for an answer: ${question}`,
      ...(typeof last["timestamp"] === "string" ? { timestamp: last["timestamp"] } : {}),
    },
  ];
}

/** What reading one session gives: the lines, what it waits on, and where its turn is. */
export type SessionView = {
  lines: unknown[];
  row: SessionRow;
  permissionRequest: string | null;
  turn: TurnMarks;
};

export class CloudTranscripts {
  private readonly api: SessionApi;
  private readonly held = new Map<string, CachedEvents>();
  private readonly posted = new Map<string, Set<string>>();

  constructor(api: SessionApi) {
    this.api = api;
  }

  /** Kept as it goes out, so its echo comes back as the reader's turn rather than a peer's. */
  notePosted(sessionId: string, text: string): void {
    const texts = this.posted.get(sessionId) ?? new Set<string>();
    // Re-added at the back, so the oldest is the one that goes.
    texts.delete(text.trim());
    texts.add(text.trim());
    for (const oldest of texts) {
      if (texts.size <= KEEP_PER_SESSION) break;
      texts.delete(oldest);
    }
    this.posted.set(sessionId, texts);
  }

  /** How many prompts the last read of `sessionId` held; null when it was never read here. */
  promptsHeld(sessionId: string): number | null {
    const events = this.held.get(sessionId)?.events;
    return events === undefined ? null : events.filter(isPrompt).length;
  }

  /**
   * Read one cloud session. The session itself is re-read on every call
   * rather than taken from the listing, because the one thing a reader opens a
   * blocked session FOR (the request parked on it) is a minute stale there.
   */
  async read(auth: CloudAuth, sessionId: string): Promise<SessionView> {
    const row = await this.api.fetchSession(auth, sessionId);
    const events = await readEvents(
      (cursor) => this.api.fetchEventsPage(auth, sessionId, cursor),
      this.held.get(sessionId) ?? NO_EVENTS,
    );
    this.held.set(sessionId, events);
    const lines = linesOf(events.events, this.posted.get(sessionId) ?? new Set());
    return {
      lines: pendingNotice(lines, pendingQuestionText(row)),
      row,
      permissionRequest: pendingPermission(row)?.requestId ?? null,
      turn: { working: row.status_bucket === "working", ...eventMarks(events.events) },
    };
  }
}
