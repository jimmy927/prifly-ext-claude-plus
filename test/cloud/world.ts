/**
 * A fake Anthropic with two connected accounts and their cloud sessions, wired
 * through `startCloud` the way `activate` wires it. Only the owner's token can
 * read or write a session, as on the real API.
 */

import { type CloudHandle, type CloudSeams, startCloud } from "../../cloud";
import {
  type Call,
  type event,
  fakeAnthropic,
  fakeCloudApi,
  json,
  row,
  seams,
  tokenReply,
} from "./fakes";

export type World = ReturnType<typeof world>;

type Row = ReturnType<typeof row>;

export const USAGE_BODY = {
  limits: [
    { kind: "session", percent: 30, resets_at: "2026-11-22T16:00:00+00:00" },
    { kind: "weekly_all", percent: 55, resets_at: "2026-11-25T16:00:00+00:00" },
  ],
  cedar_ember: null,
};

export type WorldOptions = {
  /** Wraps the fake Anthropic's fetch, to break one account's calls. */
  wrap?: (fetchFn: CloudSeams["fetch"]) => CloudSeams["fetch"];
  readClaudeSettings?: () => Promise<string | null>;
  settings?: Record<string, boolean | string>;
};

export function world(options: WorldOptions = {}) {
  const fake = fakeCloudApi();
  Object.assign(fake.settings, options.settings);
  /** Rows by id, and who owns each (by access token). */
  const rows = new Map<string, { row: Row; token: string }>();
  const pages = new Map<string, { events: ReturnType<typeof event>[]; next: string | null }[]>();
  const posted: { id: string; token: string; payload: Record<string, unknown> }[] = [];
  const archived: string[] = [];
  const environments = new Map<string, unknown[]>();
  const usage = new Map<string, unknown>();
  const created: Call[] = [];
  const handler = (call: Call): unknown => {
    if (call.path === "/v1/code/sessions") return call.method === "GET" ? list(call) : create(call);
    const session = /^\/v1\/code\/sessions\/([^/?]+)(\/[a-z-]+)?(\?.*)?$/.exec(call.path);
    if (session !== null) {
      return onSession(call, session[1] ?? "", session[2] ?? "", session[3] ?? "");
    }
    return other(call);
  };
  const other = (call: Call): unknown => {
    if (call.path.startsWith("/v1/environments")) {
      return { data: environments.get(call.token) ?? [] };
    }
    if (call.path.startsWith("/api/oauth/usage")) return usage.get(call.token);
    return call.path.includes("/code/repos/") ? { default_branch: "trunk" } : undefined;
  };
  const list = (call: Call) => ({
    data: [...rows.values()].filter((each) => each.token === call.token).map((each) => each.row),
  });
  const create = (call: Call) => {
    created.push(call);
    const id = `cse_new${created.length}`;
    const made = row(id, {
      title: String(call.body?.["title"] ?? ""),
      status_bucket: "working",
      last_event_at: "",
    });
    rows.set(id, { row: made, token: call.token });
    return { session: made };
  };
  const onSession = (call: Call, id: string, tail: string, query: string) => {
    const owned = rows.get(id);
    if (owned === undefined || owned.token !== call.token) {
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }
    if (tail === "") return { response_shape: owned.row };
    if (tail === "/teleport-events") return page(id, query);
    if (tail === "/archive") archived.push(id);
    if (tail === "/events") record(call, id);
    return tail === "/archive" || tail === "/events" ? {} : undefined;
  };
  const record = (call: Call, id: string) => {
    const events = (call.body?.["events"] ?? []) as { payload: Record<string, unknown> }[];
    for (const each of events) posted.push({ id, token: call.token, payload: each.payload });
  };
  const page = (id: string, query: string) => {
    const all = pages.get(id) ?? [];
    const cursor = /cursor=([^&]+)/.exec(query)?.[1];
    const index = cursor === undefined ? 0 : Number(decodeURIComponent(cursor));
    const found = all[index] ?? { events: [], next: null };
    return {
      data: found.events,
      ...(found.next === null ? {} : { next_cursor: found.next }),
    };
  };
  const anthropic = fakeAnthropic((call) => {
    const answer = handler(call);
    return answer === undefined ? json({ error: "no route" }, 404) : answer;
  });
  const env = seams(options.wrap?.(anthropic.fetch) ?? anthropic.fetch, {
    ...(options.readClaudeSettings === undefined
      ? {}
      : { readClaudeSettings: options.readClaudeSettings }),
  });
  const parts = { cloud: [] as string[], usage: [] as string[] };
  const started = startCloud(fake.api, env, {
    cloud: (text) => parts.cloud.push(text),
    usage: (text) => parts.usage.push(text),
  });
  if (!("accounts" in started)) throw new Error(`cloud did not start: ${started.reason}`);
  const handle: CloudHandle = started;
  /** Connect an account as a login would have, and answer its token. */
  async function connect(email: string, tag: string): Promise<string> {
    const { readTokens } = await import("../../cloud/oauth");
    await handle.accounts.saveTokens(
      readTokens(JSON.stringify(tokenReply(email, tag)), env.now()),
      null,
    );
    return `access-${tag}`;
  }
  return {
    fake,
    handle,
    env,
    anthropic,
    rows,
    pages,
    posted,
    archived,
    environments,
    usage,
    created,
    parts,
    connect,
    /** Give `token`'s account a session. */
    add(token: string, id: string, over: Record<string, unknown> = {}) {
      rows.set(id, { row: row(id, over), token });
    },
    source() {
      const source = fake.source();
      if (source === null) throw new Error("no session source registered");
      return source;
    },
  };
}
