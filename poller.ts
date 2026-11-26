/**
 * The usage poll: every five minutes each login's limits are read
 * (`usage.ts`) and handed to the host with `api.limits.report`. A failed read
 * is not reported (the host keeps the last good one) and that login waits
 * twice as long after each failure, up to half an hour, then back to five
 * minutes after a good read: the endpoint answers 429 when asked too often.
 * With the setting off nothing is read and no token is renewed.
 */

import type { AccountInfo, LimitsReading } from "@prifly/extension-api";
import type { FreeReset } from "./freeResets";
import { clock } from "./rotator";
import type { LoginRead } from "./usage";

export const EVERY_MS = 5 * 60_000;
export const AT_MOST_MS = 30 * 60_000;
/** A tick a little early still finds a login due. */
const SLACK_MS = 5_000;

/** A Claude login on this machine: its email, as `api.limits.report` keys it, and its folder. */
export type Login = { email: string; configDir: string; refused: boolean };

/** The wait before the next read of a login, after this many failures in a row. */
export function nextDelay(failures: number): number {
  return Math.min(EVERY_MS * 2 ** failures, AT_MOST_MS);
}

/**
 * The logins to read out of `api.accounts()`: this host's own (`machineId`
 * null, since the files are read here) with a config folder (`configDir` is
 * null for a cloud-only login and another machine's default). A refused login
 * stays in, as prifly's own poller kept reading a local folder's: its
 * organization can allow OAuth again; it is read at the slowest pace. One
 * login per email, since a reading is filed under the email.
 */
export function loginsOf(accounts: readonly AccountInfo[]): Login[] {
  const seen = new Set<string>();
  const logins: Login[] = [];
  for (const account of accounts) {
    if (account.machineId !== null || account.configDir === null || seen.has(account.email))
      continue;
    seen.add(account.email);
    logins.push({ email: account.email, configDir: account.configDir, refused: account.refused });
  }
  return logins;
}

export type PollerDeps = {
  /** The setting: false reads nothing and renews nothing. */
  enabled: () => boolean;
  logins: () => Login[];
  read: (configDir: string, now: number) => Promise<LoginRead>;
  report: (email: string, reading: LimitsReading) => void;
  /** A good read's free resets (null: no grant), as `report` is called with its reading. */
  freeReset?: (email: string, freeReset: FreeReset | null) => void;
  /** After each round, a failed read or not: the free-resets item is said again. */
  roundDone?: () => void;
  /** Called with this part of the status line; "" when there is nothing to say. */
  status: (text: string) => void;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  now?: () => number;
  /** What the status line says when there is no login to read; the CLI logins' wording when left out. */
  none?: string;
};

type LoginState = { failures: number; due: number };

export class UsagePoller {
  private readonly states = new Map<string, LoginState>();
  private readonly deps: PollerDeps;
  private readonly now: () => number;
  private last = "";
  private running = false;

  constructor(deps: PollerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.show();
  }

  /** The status line's part: the last poll, or that polling is off. */
  show(): void {
    if (!this.deps.enabled()) this.deps.status("Usage polling is off");
    else this.deps.status(this.last === "" ? "Usage polling is on. Not polled yet." : this.last);
  }

  /** One round: every login that is due is read, one after the other. */
  async poll(): Promise<void> {
    if (!this.deps.enabled() || this.running) return;
    this.running = true;
    try {
      await this.round();
    } finally {
      this.running = false;
    }
  }

  private async round(): Promise<void> {
    const logins = this.deps.logins();
    const started = this.now();
    let read = 0;
    for (const login of logins) {
      const state = this.states.get(login.email) ?? { failures: 0, due: 0 };
      if (started < state.due - SLACK_MS) continue;
      if (await this.readOne(login, state)) read += 1;
    }
    this.last =
      logins.length === 0
        ? `Usage poll at ${clock(started)}: ${this.deps.none ?? "no login with a config folder on this machine"}`
        : `Last usage poll ${clock(started)}: read ${read} of ${logins.length} logins`;
    this.show();
    this.deps.roundDone?.();
  }

  private async readOne(login: Login, state: LoginState): Promise<boolean> {
    const at = this.now();
    const result = await this.deps.read(login.configDir, at);
    state.failures = result.kind === "read" ? 0 : state.failures + 1;
    // A refused login is asked at the slowest pace, a good read or not.
    state.due = at + (login.refused ? AT_MOST_MS : nextDelay(state.failures));
    this.states.set(login.email, state);
    if (result.kind === "read") {
      this.deps.report(login.email, result.reading);
      this.deps.freeReset?.(login.email, result.freeReset);
      this.deps.log("usage_read", { email: login.email, limits: result.reading.limits.length });
      return true;
    }
    this.deps.log("usage_failed", {
      email: login.email,
      error: result.error,
      refused: result.refused,
      signed_out: result.signedOut,
      next_in_min: Math.round(nextDelay(state.failures) / 60_000),
    });
    return false;
  }
}
