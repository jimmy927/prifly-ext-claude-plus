/**
 * What the cloud tests stand on: a fake `api.secrets`, a fake Anthropic (a
 * `fetch` that answers by method and path and records every call), a fake
 * `api` with the session-source members, and the raw shapes the sessions API
 * returns. No test here opens a browser, touches a real credential or makes a
 * network call.
 */

import type {
  AccountInfo,
  ExtensionApi,
  ExtensionSecretsApi,
  ExtensionTool,
  LimitsReading,
  SessionSource,
} from "@prifly/extension-api";
import type { CloudSeams } from "../../cloud";
import { account } from "../fixtures";

export function fakeSecrets(): ExtensionSecretsApi & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      if (value === null) store.delete(key);
      else store.set(key, value);
    },
    keys: async (prefix = "") => [...store.keys()].filter((key) => key.startsWith(prefix)).sort(),
  };
}

/** One call the fake Anthropic saw. */
export type Call = {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | null;
  /** The bearer token, which says which account asked. */
  token: string;
};

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** A handler returns a `Response`, or a JSON body (answered 200), or undefined for "no such route". */
export type Handler = (call: Call) => Response | unknown | undefined;

export function fakeAnthropic(handler: Handler): {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      const call: Call = {
        method: init?.method ?? "GET",
        url,
        path: url
          .replace("https://api.anthropic.com", "")
          .replace("https://platform.claude.com", ""),
        headers,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        token: (headers.get("Authorization") ?? "").replace("Bearer ", ""),
      };
      calls.push(call);
      const answer = handler(call);
      if (answer instanceof Response) return answer;
      if (answer === undefined) return json({ error: `no route ${call.method} ${call.path}` }, 404);
      return json(answer);
    },
  };
}

/** The token endpoint's reply for a login or a refresh. */
export function tokenReply(email: string, tag: string, expiresIn = 28_800) {
  return {
    access_token: `access-${tag}`,
    refresh_token: `refresh-${tag}`,
    expires_in: expiresIn,
    organization: { uuid: `org-${email}` },
    account: { email_address: email },
  };
}

/** A session row as the control plane reports it. */
export function row(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    title: `title of ${id}`,
    status: "active",
    status_bucket: "completed",
    worker_status: "idle",
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-21T10:00:00Z",
    last_event_at: "2026-11-21T10:05:00Z",
    config: {
      model: "claude-opus-5",
      sources: [{ url: "https://github.com/acme/app", revision: "main" }],
    },
    external_metadata: { last_served_model: "claude-opus-5-1" },
    ...over,
  };
}

/** One teleport event, as the API wraps a stored line. */
export function event(
  id: string,
  type: string,
  payload: Record<string, unknown>,
  at = "2026-11-21T10:00:00Z",
) {
  return { event_id: id, event_type: type, created_at: at, is_compaction: false, payload };
}

export type FakeCloudApi = {
  api: ExtensionApi;
  statuses: string[];
  logs: string[];
  secrets: ReturnType<typeof fakeSecrets>;
  /** The source `api.sessionSource` was given. */
  source: () => SessionSource | null;
  /** Every `sessionSourceChanged(id)`, in order; undefined for the bare call. */
  changed: (string | undefined)[];
  tools: ExtensionTool[];
  reports: { email: string; reading: LimitsReading }[];
  /** The URLs `api.openUrl` was asked to open (nothing opens). */
  opened: string[];
  /** What `api.dialog` answers, in order. */
  dialogAnswers: (string | null)[];
  accounts: AccountInfo[];
  settings: Record<string, boolean | string>;
  /** Tells the extension the reader changed a setting. */
  settingsChanged: () => void;
};

type Options = { features?: string[]; withSecrets?: boolean; local?: AccountInfo[] };

export function fakeCloudApi(options: Options = {}): FakeCloudApi {
  let source: SessionSource | null = null;
  let onSettings: (values: Record<string, boolean | string>) => void = () => undefined;
  const fake: FakeCloudApi = {
    api: undefined as unknown as ExtensionApi,
    statuses: [],
    logs: [],
    secrets: fakeSecrets(),
    source: () => source,
    changed: [],
    tools: [],
    reports: [],
    opened: [],
    dialogAnswers: [],
    accounts: options.local ?? [
      account("local", { email: "local@example.com", configDir: "/home/x/.claude" }),
    ],
    settings: { cloudSessions: true, pollUsage: true, cloudModel: "default" },
    settingsChanged: () => onSettings(fake.settings),
  };
  const parts = {
    features: options.features ?? [
      "settings",
      "status",
      "secrets",
      "session-source",
      "limits-report",
    ],
    get settings() {
      return fake.settings;
    },
    onSettings: (handler: typeof onSettings) => {
      onSettings = handler;
    },
    status: (text: string) => void fake.statuses.push(text),
    log: (event: string) => void fake.logs.push(event),
    accounts: () => fake.accounts,
    sessionSource: (given: SessionSource) => {
      source = given;
    },
    sessionSourceChanged: (id?: string) => void fake.changed.push(id),
    tools: {
      register: (tools: ExtensionTool[]) => void fake.tools.splice(0, fake.tools.length, ...tools),
    },
    limits: {
      report: (email: string, reading: LimitsReading) => void fake.reports.push({ email, reading }),
    },
    openUrl: async (url: string) => {
      fake.opened.push(url);
      return true;
    },
    dialog: async () => fake.dialogAnswers.shift() ?? null,
    ...(options.withSecrets === false ? {} : { secrets: fake.secrets }),
  };
  fake.api = parts as unknown as ExtensionApi;
  return fake;
}

/** A clock the test moves, and a sleep that waits for nothing. */
export function seams(
  fetchFn: CloudSeams["fetch"],
  over: Partial<CloudSeams> = {},
): CloudSeams & { clock: { now: number } } {
  const clock = { now: Date.parse("2026-11-22T12:00:00Z") };
  return {
    fetch: fetchFn,
    now: () => clock.now,
    // Yields a macrotask, so a follow loop never starves the test that waits on it.
    sleep: () => Bun.sleep(0),
    userAgent: async () => "claude-cli/2.1.0 (external, cli)",
    readClaudeSettings: async () => null,
    intervalMs: 0,
    pollMs: 0,
    clock,
    ...over,
  };
}
