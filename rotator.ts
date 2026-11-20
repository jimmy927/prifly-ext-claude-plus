/**
 * The rotation itself: what to do when a session hits a limit, and on every
 * poll for the sessions still waiting. It holds the waiting sessions and the
 * status line; the rules are `rotation.ts`'s, the api is what `index.ts`
 * hands in (`RotatorDeps`), so a test needs no host.
 */

import type {
  AccountInfo,
  ContinueOnResult,
  ExtensionLimitHit,
  ExtensionSession,
} from "@prifly/extension-api";
import {
  isAccountRefusal,
  moveChoices,
  type PlannedMove,
  Refusals,
  stillWaiting,
  type WaitingSession,
  waitsToMove,
} from "./rotation";

/** How often the sessions waiting at a limit are looked at again. */
export const POLL_MS = 60_000;

/** A session that waited this long is let go: the reader has dealt with it by hand. */
export const WAIT_FORGET_MS = 7 * 24 * 3_600_000;

export type RotatorDeps = {
  /** `api.settings.autoMove`, read at each use. */
  enabled: () => boolean;
  accounts: () => AccountInfo[];
  session: (id: string) => ExtensionSession | null;
  continueOn: (sessionId: string, accountId: string) => Promise<ContinueOnResult>;
  status: (text: string) => void;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  /** Keeps the waiting sessions across a reload; best effort. */
  save?: (waiting: WaitingSession[]) => void;
  now?: () => number;
};

/** "14:02", as the reader's clock reads it. */
export function clock(at: number): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

export class Rotator {
  private waiting = new Map<string, WaitingSession>();
  /** Sessions with a move under way: `continueOn` may wait for a turn to end. */
  private readonly moving = new Set<string>();
  private readonly deps: RotatorDeps;
  private readonly now: () => number;
  private readonly refusals: Refusals;
  private last = "";

  constructor(deps: RotatorDeps, kept: readonly WaitingSession[] = []) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.refusals = new Refusals(this.now);
    for (const wait of kept) this.waiting.set(wait.sessionId, wait);
    this.show();
  }

  /** The sessions it knows wait at a limit now. */
  waitingSessions(): WaitingSession[] {
    return [...this.waiting.values()];
  }

  /** The settings line: what it last did, or that it is off. */
  show(): void {
    if (!this.deps.enabled()) this.deps.status("Auto-move is off");
    else this.deps.status(this.last === "" ? "Auto-move is on. Nothing moved yet." : this.last);
  }

  private say(text: string): void {
    this.last = text;
    this.show();
  }

  /** `api.onLimitHit`: remember the session as waiting, and move it at once when an account has room. */
  async onHit(hit: ExtensionLimitHit): Promise<void> {
    if (!this.deps.enabled()) return;
    const wait: WaitingSession = {
      sessionId: hit.sessionId,
      accountId: hit.accountId,
      machine: this.deps.session(hit.sessionId)?.machine ?? null,
      hitAt: this.now(),
    };
    this.waiting.set(wait.sessionId, wait);
    this.persist();
    const plan = this.planFor(wait);
    if (plan === null) {
      this.say(
        `'${this.titleOf(wait.sessionId)}' hit a limit at ${clock(this.now())}; no account has room`,
      );
      return;
    }
    await this.move(wait, plan);
  }

  /** Every poll: sessions that work again or ended are dropped, the rest move when an account has room. */
  async poll(): Promise<void> {
    if (!this.deps.enabled()) return;
    this.forgetSettled();
    const plans = waitsToMove(this.waitingSessions(), this.deps.accounts(), {
      skip: this.moving,
      unusable: (machine, accountId) => this.refusals.has(machine, accountId),
    });
    for (const plan of plans) {
      const wait = this.waiting.get(plan.sessionId);
      if (wait !== undefined) await this.move(wait, plan);
    }
  }

  private forgetSettled(): void {
    const cutoff = this.now() - WAIT_FORGET_MS;
    for (const wait of this.waitingSessions()) {
      const state = this.deps.session(wait.sessionId)?.state ?? null;
      if (!stillWaiting(state) || wait.hitAt < cutoff) this.waiting.delete(wait.sessionId);
    }
    this.persist();
  }

  private planFor(wait: WaitingSession): PlannedMove | null {
    const choices = moveChoices(this.deps.accounts(), {
      exclude: [wait.accountId],
      unusable: (accountId) => this.refusals.has(wait.machine, accountId),
    });
    return choices.length === 0 ? null : { sessionId: wait.sessionId, choices };
  }

  /** Ask for each account in turn until one takes the session; an account the host refuses is passed over. */
  private async move(wait: WaitingSession, plan: PlannedMove): Promise<void> {
    if (this.moving.has(wait.sessionId)) return;
    this.moving.add(wait.sessionId);
    try {
      for (const accountId of plan.choices) {
        const result = await this.ask(wait.sessionId, accountId);
        if (result.ok) {
          this.moved(wait, accountId);
          return;
        }
        if (!isAccountRefusal(result.reason)) {
          this.failed(wait, accountId, result.reason ?? "refused");
          return;
        }
        this.refusals.note(wait.machine, accountId);
        this.deps.log("skipped", { session: wait.sessionId.slice(0, 8), account: accountId });
      }
      this.say(
        `'${this.titleOf(wait.sessionId)}' stays at its limit at ${clock(this.now())}; no login could take it`,
      );
    } finally {
      this.moving.delete(wait.sessionId);
    }
  }

  private async ask(sessionId: string, accountId: string): Promise<ContinueOnResult> {
    try {
      return await this.deps.continueOn(sessionId, accountId);
    } catch (caught) {
      return { ok: false, reason: caught instanceof Error ? caught.message : String(caught) };
    }
  }

  private moved(wait: WaitingSession, accountId: string): void {
    this.waiting.delete(wait.sessionId);
    this.persist();
    this.deps.log("moved", { session: wait.sessionId.slice(0, 8), account: accountId });
    this.say(
      `Moved '${this.titleOf(wait.sessionId)}' to ${this.nameOf(accountId)} at ${clock(this.now())}`,
    );
  }

  private failed(wait: WaitingSession, accountId: string, reason: string): void {
    this.deps.log("move_failed", {
      session: wait.sessionId.slice(0, 8),
      account: accountId,
      reason,
    });
    this.say(`Could not move '${this.titleOf(wait.sessionId)}' at ${clock(this.now())}: ${reason}`);
  }

  private titleOf(sessionId: string): string {
    const title = this.deps.session(sessionId)?.title ?? "";
    return title === "" ? sessionId.slice(0, 8) : title;
  }

  private nameOf(accountId: string): string {
    return this.deps.accounts().find((account) => account.id === accountId)?.label ?? accountId;
  }

  private persist(): void {
    this.deps.save?.(this.waitingSessions());
  }
}
