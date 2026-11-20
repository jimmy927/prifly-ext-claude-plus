/**
 * The rotation itself: what to do when a session hits a limit, and on every
 * poll for the sessions the host says wait at one (`ExtensionSession.limitWait`,
 * also those that stopped before this extension loaded). It holds only the
 * moves under way and the status line; the rules are `rotation.ts`'s, the api
 * is what `index.ts` hands in (`RotatorDeps`), so a test needs no host.
 */

import type {
  AccountInfo,
  ContinueOnResult,
  ExtensionLimitHit,
  ExtensionSession,
} from "@prifly/extension-api";
import { choicesFor, waitsToMove } from "./rotation";

/** How often the sessions waiting at a limit are looked at again. */
export const POLL_MS = 60_000;

export type RotatorDeps = {
  /** `api.settings.autoMove`, read at each use. */
  enabled: () => boolean;
  accounts: () => AccountInfo[];
  sessions: () => ExtensionSession[];
  session: (id: string) => ExtensionSession | null;
  continueOn: (sessionId: string, accountId: string) => Promise<ContinueOnResult>;
  status: (text: string) => void;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  now?: () => number;
};

/** "14:02", as the reader's clock reads it. */
export function clock(at: number): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

export class Rotator {
  /** Sessions with a move under way: `continueOn` may wait for a turn to end. */
  private readonly moving = new Set<string>();
  private readonly deps: RotatorDeps;
  private readonly now: () => number;
  private last = "";

  constructor(deps: RotatorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.show();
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

  /** `api.onLimitHit`: move the session at once when an account on its machine has room. */
  async onHit(hit: ExtensionLimitHit): Promise<void> {
    if (!this.deps.enabled()) return;
    const session = this.deps.session(hit.sessionId);
    // The reader left this wait where it is.
    if (session?.limitWait?.auto === false) return;
    const choices = choicesFor(session ?? {}, this.deps.accounts(), hit.accountId);
    if (choices.length === 0) {
      this.say(
        `'${this.titleOf(hit.sessionId)}' hit a limit at ${clock(this.now())}; no account has room`,
      );
      return;
    }
    await this.move(hit.sessionId, choices[0] ?? "");
  }

  /** Every poll: the sessions waiting at a limit move when an account has room. */
  async poll(): Promise<void> {
    if (!this.deps.enabled()) return;
    const plans = waitsToMove(this.deps.sessions(), this.deps.accounts(), this.moving);
    for (const plan of plans) await this.move(plan.sessionId, plan.choices[0] ?? "");
  }

  private async move(sessionId: string, accountId: string): Promise<void> {
    if (this.moving.has(sessionId) || accountId === "") return;
    this.moving.add(sessionId);
    try {
      const result = await this.ask(sessionId, accountId);
      if (result.ok) {
        this.deps.log("moved", { session: sessionId.slice(0, 8), account: accountId });
        this.say(
          `Moved '${this.titleOf(sessionId)}' to ${this.nameOf(accountId)} at ${clock(this.now())}`,
        );
        return;
      }
      const reason = result.reason ?? "refused";
      this.deps.log("move_failed", { session: sessionId.slice(0, 8), account: accountId, reason });
      this.say(`Could not move '${this.titleOf(sessionId)}' at ${clock(this.now())}: ${reason}`);
    } finally {
      this.moving.delete(sessionId);
    }
  }

  private async ask(sessionId: string, accountId: string): Promise<ContinueOnResult> {
    try {
      return await this.deps.continueOn(sessionId, accountId);
    } catch (caught) {
      return { ok: false, reason: caught instanceof Error ? caught.message : String(caught) };
    }
  }

  private titleOf(sessionId: string): string {
    const title = this.deps.session(sessionId)?.title ?? "";
    return title === "" ? sessionId.slice(0, 8) : title;
  }

  private nameOf(accountId: string): string {
    return this.deps.accounts().find((account) => account.id === accountId)?.label ?? accountId;
  }
}
