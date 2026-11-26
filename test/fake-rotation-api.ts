/**
 * A fake `api` with what the rotation uses: the accounts, the sessions, the
 * settings, `onLimitHit`, `continueOn`, `accountChooser` and `status`. What
 * it was asked is kept to look at.
 */

import type {
  AccountChooser,
  AccountInfo,
  ContinueOnResult,
  Decoration,
  ExtensionApi,
  ExtensionLimitHit,
  ExtensionSession,
  LimitsReading,
} from "@prifly/extension-api";

export type FakeRotationApi = {
  api: ExtensionApi;
  /** Every `continueOn(sessionId, accountId)` call, in order. */
  moves: { sessionId: string; accountId: string }[];
  statuses: string[];
  /** The status-bar items of every `show(…, statusBar)` call, in order. */
  shown: Decoration[][];
  /** Every `limits.report(email, reading)` call, in order. */
  reports: { email: string; reading: LimitsReading }[];
  logs: string[];
  /** The handler `onLimitHit` was given. */
  hit: (hit: ExtensionLimitHit) => Promise<void>;
  chooser: () => AccountChooser | null;
  /** Accounts and sessions the api answers with; replace them between steps. */
  accounts: AccountInfo[];
  sessions: Map<string, Partial<ExtensionSession>>;
  settings: Record<string, boolean | string>;
  /** What `continueOn` answers per account id; ok when absent. */
  answers: Map<string, ContinueOnResult>;
};

export function fakeRotationApi(accounts: AccountInfo[], linked = true): FakeRotationApi {
  let handler: ((hit: ExtensionLimitHit) => void) | null = null;
  let chooser: AccountChooser | null = null;
  const fake: FakeRotationApi = {
    api: undefined as unknown as ExtensionApi,
    moves: [],
    statuses: [],
    shown: [],
    reports: [],
    logs: [],
    hit: async (hit) => {
      handler?.(hit);
      // The handler is not awaited by the host: let its moves settle.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    chooser: () => chooser,
    accounts,
    sessions: new Map(),
    settings: { autoMove: true, pollUsage: false },
    answers: new Map(),
  };
  const session = (id: string) =>
    ({ id, title: id, cwd: "/x", state: "waiting", ...fake.sessions.get(id) }) as ExtensionSession;
  const base = {
    features: ["settings", "status", "rotation-facts"],
    accounts: () => fake.accounts,
    sessions: () => [...fake.sessions.keys()].map((id) => session(id)),
    session: (id: string) => (fake.sessions.has(id) ? session(id) : null),
    unusedSession: (id: string) => {
      const known = fake.sessions.get(id);
      return known === undefined
        ? null
        : ({ id, title: id, cwd: "/x", state: "waiting", ...known } as ExtensionSession);
    },
    get settings() {
      return fake.settings;
    },
    onSettings: () => undefined,
    status: (text: string) => void fake.statuses.push(text),
    show: (_bySession: unknown, statusBar: Decoration[]) => void fake.shown.push(statusBar),
    log: (event: string) => void fake.logs.push(event),
  };
  const linkedApi = {
    limits: {
      report: (email: string, reading: LimitsReading) => void fake.reports.push({ email, reading }),
    },
    onLimitHit: (given: (hit: ExtensionLimitHit) => void) => {
      handler = given;
    },
    continueOn: async (sessionId: string, accountId: string) => {
      fake.moves.push({ sessionId, accountId });
      return fake.answers.get(accountId) ?? { ok: true };
    },
    accountChooser: (given: AccountChooser) => {
      chooser = given;
    },
  };
  fake.api = { ...base, ...(linked ? linkedApi : {}) } as unknown as ExtensionApi;
  return fake;
}
