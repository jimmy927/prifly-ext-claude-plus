/**
 * Claude cloud sessions as real prifly sidebar rows, ported out of prifly's
 * `apps/desktop-host/src/cloud/` (commit 35769708), which the product no
 * longer has. This wires the pieces to the api:
 *
 * - `api.sessionSource` lists every connected account's cloud sessions, opens
 *   their transcripts, sends prompts, permission answers and archives to the
 *   account that owns each, and starts new ones (`source.ts`, `start.ts`);
 * - `api.sessionSourceChanged` is told when a session being followed moves
 *   (`follow.ts`) and once a minute, so the sidebar re-lists;
 * - tokens are in `api.secrets`, several accounts at once (`accounts.ts`),
 *   added and removed from the "Claude cloud accounts" launcher
 *   (`launcher.ts`, `login.ts`);
 * - cloud-only logins' plan limits are reported with `api.limits.report`
 *   (`usage.ts`);
 * - the `cloud_start` tool starts a cloud session from another session
 *   (`tool.ts`).
 *
 * Every network call goes through `seams.fetch`; a test hands in a fake.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionApi } from "@prifly/extension-api";
import type { Fetch } from "../anthropic";
import { EVERY_MS } from "../poller";
import { type AccountDeps, CloudAccounts } from "./accounts";
import { FirstListing } from "./first-listing";
import type { AccountsHandle, Unavailable } from "./launcher";
import { CloudLogin, type LoginDeps } from "./login";
import { SessionApi } from "./session-api";
import { CloudSessions } from "./source";
import { cloudStartTool } from "./tool";
import { CloudTranscripts } from "./transcript";
import { CloudUsage } from "./usage";

/** How often prifly is told to list the sessions again. */
export const LIST_MS = 60_000;

/** The parts a test replaces: the network, the clock, the files, the loopback port. */
export type CloudSeams = {
  fetch: Fetch;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  /** The `claude-cli/<version> (external, cli)` User-Agent of the usage read. */
  userAgent: () => Promise<string>;
  /** The text of `~/.claude/settings.json`, or null. */
  readClaudeSettings: () => Promise<string | null>;
  loopback?: LoginDeps["loopback"];
  /** Floor between two calls of one account; the default when left out. */
  intervalMs?: number;
  /** Between two reads of a followed session; the default when left out. */
  pollMs?: number;
};

export function realSeams(userAgent: () => Promise<string>): CloudSeams {
  return {
    fetch: (url, init) => fetch(url, init),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    userAgent,
    readClaudeSettings: async () => {
      try {
        return await readFile(join(homedir(), ".claude", "settings.json"), "utf8");
      } catch {
        return null;
      }
    },
  };
}

/** The manifest's `cloudSessions` setting; on when the host has no settings at all. */
export function cloudOn(api: ExtensionApi): boolean {
  return api.settings?.["cloudSessions"] !== false;
}

/** The manifest's `pollUsage` setting, which also turns cloud logins' usage reads off. */
function pollUsageOn(api: ExtensionApi): boolean {
  return api.settings?.["pollUsage"] !== false;
}

/** What a running cloud part offers the rest of the extension. */
export type CloudHandle = AccountsHandle & {
  sessions: CloudSessions;
  usage: CloudUsage;
  /** Reads the setting again: the status line's parts. */
  show: () => void;
  stop: () => void;
};

/** Why the cloud part cannot run on this host, or null. */
export function cloudMissing(api: ExtensionApi): string | null {
  if (api.sessionSource === undefined || api.features?.includes("session-source") !== true) {
    return 'Cloud sessions need the "session-source" feature (prifly 35769708 or later, installed as a linked checkout)';
  }
  if (api.secrets === undefined) return 'Cloud sessions need the "secrets" feature';
  return null;
}

function failure(event: string, api: ExtensionApi) {
  return (caught: unknown) => {
    api.log(event, { message: caught instanceof Error ? caught.message : String(caught) });
  };
}

/**
 * Start the cloud part: register the source and the tool, begin the timers.
 * Returns what the launcher needs and `stop`, or why it is not running.
 * `say` is this part's pieces of the status line.
 */
export function startCloud(
  api: ExtensionApi,
  seams: CloudSeams,
  say: { cloud: (text: string) => void; usage: (text: string) => void },
): CloudHandle | Unavailable {
  if (!cloudOn(api)) {
    say.cloud("Cloud sessions are off");
    return { reason: "Cloud sessions are off in Claude plus' settings." };
  }
  const missing = cloudMissing(api);
  const { secrets, sessionSource, sessionSourceChanged } = api;
  if (missing !== null || secrets === undefined || sessionSource === undefined) {
    const reason = missing ?? "Cloud sessions are unavailable";
    say.cloud(reason);
    api.log("cloud_missing_api", {});
    return { reason };
  }
  const changed = (id?: string) => sessionSourceChanged?.(id);
  const deps: AccountDeps = { fetch: seams.fetch, now: seams.now };
  const accounts = new CloudAccounts(secrets, deps);
  const sessionApi = new SessionApi({
    ...deps,
    sleep: seams.sleep,
    userAgent: seams.userAgent,
    ...(seams.intervalMs === undefined ? {} : { intervalMs: seams.intervalMs }),
  });
  const sessions = new CloudSessions({
    accounts,
    api: sessionApi,
    transcripts: new CloudTranscripts(sessionApi),
    firstListing: new FirstListing(secrets),
    changed,
    now: seams.now,
    sleep: seams.sleep,
    readClaudeSettings: seams.readClaudeSettings,
    model: () => {
      const model = api.settings?.["cloudModel"];
      return typeof model === "string" && model.trim() !== "" ? model.trim() : "default";
    },
    log: (event, fields) => api.log(event, fields ?? {}),
    ...(seams.pollMs === undefined ? {} : { pollMs: seams.pollMs }),
  });
  sessionSource(sessions.source());
  api.tools?.register([cloudStartTool(sessions, () => cloudOn(api))]);
  const login = new CloudLogin({
    ...deps,
    accounts,
    openUrl: (url) => api.openUrl(url),
    showUrl: async (url) => {
      await api.dialog({
        title: "Open this address to approve the account",
        description: "Prifly could not open your browser. Copy this address into one.",
        text: url,
        confirm: "Done",
      });
    },
    askPaste: (url) =>
      api.dialog({
        title: "Paste the code from the approval page",
        description: `Open ${url} , approve, and paste the code the page shows (it looks like code#state).`,
        text: "",
        confirm: "Connect",
      }),
    ...(seams.loopback === undefined ? {} : { loopback: seams.loopback }),
    log: (event, fields) => api.log(event, fields ?? {}),
  });
  const usage = new CloudUsage({
    accounts,
    api: sessionApi,
    local: () => api.accounts(),
    enabled: () => pollUsageOn(api),
    report: (email, reading) => api.limits?.report(email, reading),
    status: say.usage,
    log: (event, fields) => api.log(event, fields ?? {}),
    now: seams.now,
  });
  const listTimer = setInterval(() => changed(), LIST_MS);
  const usageTimer = setInterval(() => {
    usage.poll().catch(failure("cloud_usage_poll_failed", api));
  }, EVERY_MS);
  usage.poll().catch(failure("cloud_usage_poll_failed", api));
  say.cloud("Cloud sessions are on");
  api.log("cloud_started", {});
  return {
    accounts,
    login,
    sessions,
    usage,
    refresh: () => changed(),
    show: () => {
      say.cloud("Cloud sessions are on");
      usage.show();
    },
    stop: () => {
      clearInterval(listTimer);
      clearInterval(usageTimer);
      sessions.stop();
    },
  };
}
