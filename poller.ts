/**
 * The usage poll: every five minutes each login's limits are read
 * (`usage.ts`) and handed to the host with `api.limits.report`. A failed read
 * is not reported (the host keeps the last good one) and that login waits
 * twice as long after each failure, up to half an hour, then back to five
 * minutes after a good read: the endpoint answers 429 when asked too often.
 * With the setting off nothing is read and no token is renewed.
 */

import type { LimitsReading } from "@prifly/extension-api";
import { clock } from "./rotator";
import type { LoginRead } from "./usage";

export const EVERY_MS = 5 * 60_000;
export const AT_MOST_MS = 30 * 60_000;
/** A tick a little early still finds a login due. */
const SLACK_MS = 5_000;

/** A Claude login on this machine: its email, as `api.limits.report` keys it, and its folder. */
export type Login = { email: string; configDir: string };

/** The wait before the next read of a login, after this many failures in a row. */
export function nextDelay(failures: number): number {
  return Math.min(EVERY_MS * 2 ** failures, AT_MOST_MS);
}

/**
 * The logins a "Config folders" setting names: one `email=folder` per line.
 * A line that is blank, has no `=` or is a repeat of an email is left out.
 */
export function parseLogins(text: string): Login[] {
  const seen = new Set<string>();
  const logins: Login[] = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    const email = line.slice(0, Math.max(at, 0)).trim();
    const configDir = line.slice(at + 1).trim();
    if (at < 0 || email === "" || configDir === "" || seen.has(email)) continue;
    seen.add(email);
    logins.push({ email, configDir });
  }
  return logins;
}

export type PollerDeps = {
  /** The setting: false reads nothing and renews nothing. */
  enabled: () => boolean;
  logins: () => Login[];
  read: (configDir: string, now: number) => Promise<LoginRead>;
  report: (email: string, reading: LimitsReading) => void;
  /** Called with this part of the status line; "" when there is nothing to say. */
  status: (text: string) => void;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  now?: () => number;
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
        ? `Usage poll at ${clock(started)}: no logins, add them under Config folders`
        : `Last usage poll ${clock(started)}: read ${read} of ${logins.length} logins`;
    this.show();
  }

  private async readOne(login: Login, state: LoginState): Promise<boolean> {
    const at = this.now();
    const result = await this.deps.read(login.configDir, at);
    state.failures = result.kind === "read" ? 0 : state.failures + 1;
    state.due = at + nextDelay(state.failures);
    this.states.set(login.email, state);
    if (result.kind === "read") {
      this.deps.report(login.email, result.reading);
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
