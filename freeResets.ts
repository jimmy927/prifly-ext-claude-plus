/**
 * The free weekly-limit resets ("Reset for free", claude.ai Settings → Usage)
 * as one status-bar item. The host no longer carries them, so this extension
 * keeps the last value per email and says them itself. Pure: no api, no clock
 * of its own; `index.ts` hands the item to `api.show`.
 */

import type { Decoration } from "@prifly/extension-api";

/** One account's free resets: how many are left, whether one can be used now, when the grant ends. */
export type FreeReset = { left: number; usableNow: boolean; endsAt: number };

/** The key of the status-bar item. */
export const FREE_RESETS_KEY = "free-resets";

const TIME_ZONE = "Europe/Stockholm";

type Live = { email: string; reset: FreeReset };

/** The last free-reset value of each email; a failed read leaves it, an end in the past drops it. */
export class FreeResetsState {
  private readonly byEmail = new Map<string, FreeReset>();

  /** A good read: `null` (no grant) forgets the email, a value replaces the last one. */
  set(email: string, value: FreeReset | null): void {
    if (value === null) this.byEmail.delete(email);
    else this.byEmail.set(email, value);
  }

  /** The grants that have not ended at `now`, by email; the ended ones are forgotten. */
  live(now: number): Live[] {
    for (const [email, reset] of this.byEmail) {
      if (reset.endsAt <= now) this.byEmail.delete(email);
    }
    return [...this.byEmail]
      .map(([email, reset]) => ({ email, reset }))
      .sort((a, b) => a.email.localeCompare(b.email));
  }
}

function inStockholm(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, ...options });
}

/** "Sat" in Stockholm time. */
export function endDay(endsAt: number): string {
  return inStockholm({ weekday: "short" }).format(endsAt);
}

/** "Sat 28 Nov 23:59 CET": the end in Stockholm time, CEST in summer. */
export function endTime(endsAt: number): string {
  const date = inStockholm({
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(endsAt)
    .replace(",", "");
  const offset = inStockholm({ timeZoneName: "shortOffset" })
    .formatToParts(endsAt)
    .find((part) => part.type === "timeZoneName")?.value;
  return `${date} ${offset === "GMT+2" ? "CEST" : "CET"}`;
}

/** Names for the line: the email's local part, or the whole email where two share one. */
function namesOf(emails: readonly string[]): string[] {
  const locals = emails.map((email) => email.split("@")[0] ?? email);
  return emails.map((email, index) =>
    locals.filter((local) => local === locals[index]).length > 1 ? email : (locals[index] ?? email),
  );
}

const resets = (count: number) => (count === 1 ? "free reset" : "free resets");

/**
 * The status-bar line: `↺ jimmy, erik: 1 free reset each · ends Sat`, or with
 * differing counts `↺ jimmy 2, erik 1 free resets · ends Sat`; the end is the
 * soonest one's. "" with no grant.
 */
export function lineText(live: readonly Live[]): string {
  const [first] = live;
  if (first === undefined) return "";
  const names = namesOf(live.map((each) => each.email));
  const same = live.every((each) => each.reset.left === first.reset.left);
  const soonest = Math.min(...live.map((each) => each.reset.endsAt));
  const what = same
    ? `${names.join(", ")}: ${first.reset.left} ${resets(first.reset.left)}${live.length > 1 ? " each" : ""}`
    : `${names.map((name, index) => `${name} ${live[index]?.reset.left}`).join(", ")} free resets`;
  return `↺ ${what} · ends ${endDay(soonest)}`;
}

/** The tooltip, a line per account: email, resets left, usable now or not, the end in CET. */
export function tooltipLines(live: readonly Live[]): string[] {
  return live.map(
    ({ email, reset }) =>
      `${email}: ${reset.left} ${resets(reset.left)} left, ${reset.usableNow ? "usable now" : "not usable yet"}, ends ${endTime(reset.endsAt)}`,
  );
}

/** The status-bar item, or null with no live grant (the item is cleared). */
export function freeResetsItem(state: FreeResetsState, now: number): Decoration | null {
  const live = state.live(now);
  if (live.length === 0) return null;
  return {
    key: FREE_RESETS_KEY,
    icon: "clock",
    label: lineText(live),
    tone: live.some((each) => each.reset.usableNow) ? "info" : "muted",
    details: tooltipLines(live),
  };
}
