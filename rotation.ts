/**
 * Which Claude account has room, and which waiting sessions move: the pure
 * rules of prifly's product rotation, ported over what `api.accounts()`
 * gives an extension (`AccountInfo`: one entry per login, with its limits).
 * Ported from prifly's `packages/wire/src/account-pick.ts` (`roomOf`,
 * `mostRoom`), `apps/desktop-host/src/limit-move.ts` (`waitsToMove`) and
 * `apps/desktop-host/src/accounts/continue-on.ts` (`continueOnNext`).
 *
 * No api calls and no clock of its own, so every rule is tested over
 * fixtures shaped like `api.accounts()` output.
 *
 * What `AccountInfo` does not say, and how each is handled here:
 * - which machine a login has a folder on: the host's `continueOn` maps the
 *   asked login to its folder on the session's machine and refuses with
 *   "not logged in on <machine>" when there is none; `isAccountRefusal`
 *   recognises that, `Refusals` remembers it per machine, and `moveChoices`
 *   leaves such a login out for that machine.
 * - whether a login is refused (needs logging in again): the same, the host's
 *   `continueOn` answers "needs logging in again on <machine>".
 * - the model a session runs: every limit counts, as for an unknown model.
 */

import type { AccountInfo, AccountLimitInfo } from "@prifly/extension-api";

/** Below this, an account has room enough to be worth continuing on. */
export const ROOM_BELOW_PERCENT = 80;

/** A limit this full is spent: a session there would stop at once. */
export const SPENT_PERCENT = 100;

/**
 * The model a weekly limit is scoped to — "Fable" from "Weekly, Fable only" —
 * or null for a limit on every model.
 */
export function limitModel(limit: Pick<AccountLimitInfo, "label" | "title">): string | null {
  if (!limit.label.startsWith("7") || limit.label === "7d") return null;
  const named = /^Weekly, (.+) only$/.exec(limit.title)?.[1];
  return named ?? limit.label.slice(1);
}

/**
 * Whether a limit stops a session on `model`. Unknown model (null, or Claude
 * Code's unnamed default): every limit counts.
 */
export function limitApplies(
  limit: Pick<AccountLimitInfo, "label" | "title">,
  model: string | null,
): boolean {
  const scoped = limitModel(limit);
  if (scoped === null || model === null || model === "" || model === "default") return true;
  if (scoped.length <= 1) return true;
  return model.toLowerCase().includes(scoped.toLowerCase());
}

export type Room = {
  account: AccountInfo;
  /** The fullest limit that applies; null when the account reports none. */
  fullest: AccountLimitInfo | null;
  /** Every limit that applies is under `ROOM_BELOW_PERCENT`. */
  hasRoom: boolean;
  /** When it has room again: the latest reset of the limits that stop it; null when it has room. */
  opensAt: number | null;
};

/**
 * A cloud-only login has no local account: its id is its email, and no
 * session can run on it (`AccountInfo.id`).
 */
export function isCloudOnly(account: Pick<AccountInfo, "id" | "email">): boolean {
  return account.id.toLowerCase() === account.email.toLowerCase();
}

/** One account's room for a session on `model`; null before its first good read, and for a cloud-only login. */
export function roomOf(account: AccountInfo, model: string | null): Room | null {
  if (account.readAt === null || isCloudOnly(account)) return null;
  const limits = account.limits.filter((limit) => limitApplies(limit, model));
  const fullest = limits.reduce<AccountLimitInfo | null>(
    (most, limit) => (most === null || limit.usedPercent > most.usedPercent ? limit : most),
    null,
  );
  const stopping = limits.filter((limit) => limit.usedPercent >= ROOM_BELOW_PERCENT);
  const opensAt =
    stopping.length === 0
      ? null
      : Math.max(...stopping.map((limit) => limit.resetsAt ?? Number.POSITIVE_INFINITY));
  return { account, fullest, hasRoom: stopping.length === 0, opensAt };
}

function weeklyOf(room: Room): number {
  return room.account.limits.find((limit) => limit.label === "7d")?.usedPercent ?? 0;
}

/** The fuller account last; a tie goes to the lower weekly one. */
function byMostRoom(a: Room, b: Room): number {
  const fuller = (a.fullest?.usedPercent ?? 0) - (b.fullest?.usedPercent ?? 0);
  return fuller !== 0 ? fuller : weeklyOf(a) - weeklyOf(b);
}

export function isSpent(room: Room): boolean {
  return (room.fullest?.usedPercent ?? 0) >= SPENT_PERCENT;
}

export type PickOptions = {
  model?: string | null;
  /** Account ids left out (the one a session is leaving). */
  exclude?: readonly string[];
  /** Accounts that cannot take this session (refused, not logged in on its machine). */
  unusable?: (accountId: string) => boolean;
};

/**
 * Every account worth considering, best first, in the product's tiers: those
 * with room (the fullest limit lowest first, a tie to the lower weekly one);
 * then those with no room that are not spent; then the rest, the one that
 * opens soonest first. An account not read yet is never in it.
 */
export function rankByRoom(accounts: readonly AccountInfo[], options: PickOptions = {}): Room[] {
  const model = options.model ?? null;
  const exclude = new Set(options.exclude ?? []);
  const rooms = accounts
    .filter((account) => !exclude.has(account.id) && options.unusable?.(account.id) !== true)
    .map((account) => roomOf(account, model))
    .filter((room) => room !== null);
  const open = rooms.filter((room) => room.hasRoom).sort(byMostRoom);
  const usable = rooms.filter((room) => !room.hasRoom && !isSpent(room)).sort(byMostRoom);
  const soonest = rooms
    .filter((room) => !room.hasRoom && isSpent(room))
    .sort((a, b) => (a.opensAt ?? 0) - (b.opensAt ?? 0) || byMostRoom(a, b));
  return [...open, ...usable, ...soonest];
}

/** The account with the most room, or null when none has been read. */
export function mostRoom(accounts: readonly AccountInfo[], options: PickOptions = {}): Room | null {
  return rankByRoom(accounts, options)[0] ?? null;
}

/**
 * The ids a session may move to, best first: only accounts that have room
 * (a move to one without leaves the session at a limit all the same), not
 * `exclude`d, not `unusable` for it.
 */
export function moveChoices(accounts: readonly AccountInfo[], options: PickOptions = {}): string[] {
  return rankByRoom(accounts, options)
    .filter((room) => room.hasRoom)
    .map((room) => room.account.id);
}

/** A session stopped at a usage limit that this extension has not yet moved. */
export type WaitingSession = {
  sessionId: string;
  /** The account it ran on when it hit (`ExtensionLimitHit.accountId`). */
  accountId: string;
  /** The machine it runs on (`ExtensionSession.machine`); null: here. */
  machine: string | null;
  /** When the hit was heard, epoch ms. */
  hitAt: number;
};

/** One waiting session and the accounts to try for it, best first. */
export type PlannedMove = { sessionId: string; choices: string[] };

/**
 * The waiting sessions to move now: not already being moved (`skip`) and with
 * at least one other account that has room for them (`moveChoices`, leaving
 * out the account they wait on and what is `unusable` on their machine).
 */
export function waitsToMove(
  waiting: readonly WaitingSession[],
  accounts: readonly AccountInfo[],
  options: {
    skip?: ReadonlySet<string>;
    unusable?: (machine: string | null, accountId: string) => boolean;
  } = {},
): PlannedMove[] {
  return waiting
    .filter((wait) => options.skip?.has(wait.sessionId) !== true)
    .map((wait) => ({
      sessionId: wait.sessionId,
      choices: moveChoices(accounts, {
        exclude: [wait.accountId],
        unusable: (accountId) => options.unusable?.(wait.machine, accountId) === true,
      }),
    }))
    .filter((plan) => plan.choices.length > 0);
}

/** Session states in which a session no longer waits at its limit: it works again, or is gone. */
const NOT_WAITING = new Set(["working", "starting", "agents", "ended", "error"]);

/** Whether a session in `state` (null: unknown to the host) still waits where it stopped. */
export function stillWaiting(state: string | null): boolean {
  return state !== null && !NOT_WAITING.has(state);
}

/**
 * Whether the host's `continueOn` refused `reason` for this account (not
 * logged in on the session's machine, needs logging in again, no longer
 * known), so another account may do; any other reason holds for all.
 */
export function isAccountRefusal(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  return /is not logged in on|needs logging in again|not known here/i.test(reason);
}

/** How long a refusal is remembered: a login the reader fixes is tried again after this. */
export const REFUSAL_MS = 10 * 60_000;

/** Accounts the host refused for a session's machine, remembered for `REFUSAL_MS`. */
export class Refusals {
  private readonly noted = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private key(machine: string | null, accountId: string): string {
    return `${machine ?? ""}\n${accountId}`;
  }

  note(machine: string | null, accountId: string): void {
    this.noted.set(this.key(machine, accountId), this.now());
  }

  has(machine: string | null, accountId: string): boolean {
    const key = this.key(machine, accountId);
    const at = this.noted.get(key);
    if (at === undefined) return false;
    if (this.now() - at < REFUSAL_MS) return true;
    this.noted.delete(key);
    return false;
  }
}
