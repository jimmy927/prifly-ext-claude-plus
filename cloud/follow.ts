/**
 * Keeping an open cloud session's transcript current while it works.
 *
 * A cloud session streams nothing here: its transcript is read when prifly
 * asks for it, and a prompt sent to it was answered while the window went on
 * showing the transcript as it was before (the reply only appeared on the
 * next open). So after a prompt, and while a session is working, it is read
 * again every few seconds, and a change is told to prifly with
 * `api.sessionSourceChanged(id)`, which reads the transcript again for every
 * window that has it open.
 */

import type { TurnMarks } from "./transcript";

/** Between two reads of one session. */
export const POLL_MS = 3_000;
/**
 * The longest one follow runs past its last start: `status_bucket` has sat on
 * "working" for hours on a session doing nothing, and a turn longer than this
 * is still read on the next open.
 */
export const FOLLOW_MS = 15 * 60_000;

export type Follow = {
  /**
   * How many prompts the session must hold before the last one can have been
   * answered: the count before the first send plus one per send; null when
   * none went out, or none was counted before it (never read here).
   */
  expectPrompts: number | null;
  /** A prompt went out and its reply has not been seen yet. */
  awaitReply: boolean;
  /** Stop here whatever happens. */
  until: number;
};

/**
 * Whether to read the session again after this read. Decided on the server's
 * clock alone (the last answer against the last prompt, both `created_at`) and
 * the prompt count, so neither a skewed local clock nor an answer to an
 * earlier prompt reads as the reply to the latest one.
 */
export function keepFollowing(follow: Follow, turn: TurnMarks, now: number): boolean {
  if (now >= follow.until) return false;
  if (turn.working) return true;
  if (!follow.awaitReply) return false;
  // Posted, but its echo is not there yet: the worker has not picked it up.
  if (follow.expectPrompts !== null && turn.prompts < follow.expectPrompts) return true;
  return turn.answeredAt <= turn.lastPromptAt;
}

/**
 * The follow once another prompt went out (`sent`: how many prompts the
 * session held before it, null when unknown) or a read found it working
 * (`sent` undefined).
 */
export function restarted(
  held: Follow | undefined,
  sent: { promptsBefore: number | null } | undefined,
  now: number,
): Follow {
  const until = now + FOLLOW_MS;
  if (sent === undefined) {
    return held === undefined
      ? { expectPrompts: null, awaitReply: false, until }
      : { ...held, until };
  }
  const before = held?.awaitReply === true ? held.expectPrompts : sent.promptsBefore;
  return { expectPrompts: before === null ? null : before + 1, awaitReply: true, until };
}

/** What a read gives the loop: what changed is worth telling prifly, and where the turn is. */
export type FollowRead = { mark: string; turn: TurnMarks };

export type FollowDeps = {
  /** One read of the session; null for a read to skip (the API refused this once); "stop" when no account can read it. */
  read: (sessionId: string) => Promise<FollowRead | null | "stop">;
  /** `api.sessionSourceChanged`. */
  changed: (sessionId: string) => void;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  pollMs: number;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
};

export class Follower {
  private readonly deps: FollowDeps;
  private readonly following = new Map<string, Follow>();
  private stopped = false;

  constructor(deps: FollowDeps) {
    this.deps = deps;
  }

  /** End every loop: the extension is stopping. */
  stop(): void {
    this.stopped = true;
  }

  /** Whether a loop runs for this session. */
  isFollowing(sessionId: string): boolean {
    return this.following.has(sessionId);
  }

  /**
   * Follow `sessionId` from now: after a prompt went out to it (`sent`), or
   * when a read found it working. One loop per session; a second start only
   * moves the first one's marks. Resolves when the loop it started ends.
   */
  follow(sessionId: string, sent?: { promptsBefore: number | null }): Promise<void> {
    const held = this.following.get(sessionId);
    this.following.set(sessionId, restarted(held, sent, this.deps.now()));
    if (held !== undefined) return Promise.resolve();
    // Nobody awaits the loop: whatever ends it is logged here, never left to
    // reject unhandled (a dropped network mid-sleep is a plain `TypeError`).
    return this.loop(sessionId).catch((error: unknown) => {
      this.deps.log("follow_stopped", {
        session: sessionId.slice(0, 12),
        error: error instanceof Error ? error.message.slice(0, 200) : String(error),
      });
    });
  }

  private async loop(sessionId: string): Promise<void> {
    let sent = "";
    try {
      for (;;) {
        await this.deps.sleep(this.deps.pollMs);
        if (this.stopped) return;
        const read = await this.deps.read(sessionId);
        if (read === "stop") return;
        if (read === null) continue;
        if (read.mark !== sent) {
          this.deps.changed(sessionId);
          sent = read.mark;
        }
        const marks = this.following.get(sessionId);
        if (marks === undefined || !keepFollowing(marks, read.turn, this.deps.now())) return;
      }
    } finally {
      this.following.delete(sessionId);
    }
  }
}
