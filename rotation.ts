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
 * The facts it reads are the "rotation-facts" ones: `AccountInfo.machineId`
 * and `refused`, `ExtensionSession.accountId`, `model` and `limitWait`.
 */

import type { AccountInfo, AccountLimitInfo, ExtensionSession } from "@prifly/extension-api";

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

/** One account's room for a session on `model`; null before its first good read, for a refused login and for a cloud-only one. */
export function roomOf(account: AccountInfo, model: string | null): Room | null {
  if (account.readAt === null || account.refused || isCloudOnly(account)) return null;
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
  /**
   * Only the logins whose folder is on this machine (`AccountInfo.machineId`,
   * null: this host); left out, every machine's.
   */
  machine?: string | null;
};

/** The accounts whose login folder is on `machine` (null: this host). */
export function accountsOn(
  accounts: readonly AccountInfo[],
  machine: string | null,
): AccountInfo[] {
  return accounts.filter((account) => account.machineId === machine);
}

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
    .filter((account) => !exclude.has(account.id))
    .filter((account) => options.machine === undefined || account.machineId === options.machine)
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
 * `exclude`d, and on the session's machine when `machine` is given.
 */
export function moveChoices(accounts: readonly AccountInfo[], options: PickOptions = {}): string[] {
  return rankByRoom(accounts, options)
    .filter((room) => room.hasRoom)
    .map((room) => room.account.id);
}

/** One waiting session and the accounts to try for it, best first. */
export type PlannedMove = { sessionId: string; choices: string[] };

/**
 * The sessions stopped at a usage limit that the reader left to continue
 * (`limitWait.auto`: off means they opted that wait out of moving), on a
 * known account, not already being moved (`skip`), and with at least one
 * other account on their machine that has room for their model.
 */
export function waitsToMove(
  sessions: readonly ExtensionSession[],
  accounts: readonly AccountInfo[],
  skip: ReadonlySet<string> = new Set(),
): PlannedMove[] {
  return sessions
    .filter(
      (session) =>
        session.limitWait?.auto === true &&
        session.accountId !== undefined &&
        !skip.has(session.id),
    )
    .map((session) => ({
      sessionId: session.id,
      choices: moveChoices(accounts, {
        exclude: session.accountId === undefined ? [] : [session.accountId],
        machine: session.machine ?? null,
        model: session.model ?? null,
      }),
    }))
    .filter((plan) => plan.choices.length > 0);
}

/**
 * The accounts to try for one session, by what the host knows of it: its own
 * account excluded, its machine's logins only, its model's limits.
 */
export function choicesFor(
  session: Pick<ExtensionSession, "accountId" | "machine" | "model">,
  accounts: readonly AccountInfo[],
  fallbackAccountId?: string,
): string[] {
  const leaving = session.accountId ?? fallbackAccountId;
  return moveChoices(accounts, {
    exclude: leaving === undefined ? [] : [leaving],
    machine: session.machine ?? null,
    model: session.model ?? null,
  });
}
