/**
 * prifly-ext-claude-plus: what prifly's product no longer does, as a private
 * extension for its developer. Account rotation:
 *
 * - at a limit, a session moves to the account with the most room
 *   (`api.onLimitHit`, `api.continueOn`);
 * - sessions already waiting at a limit move once another account has room
 *   (a poll of `api.accounts()`, which asks no network);
 * - new sessions can start on the account with the most room
 *   (`api.accountChooser`, the Accounts dialog's "Next session" select);
 * - every five minutes each login's usage is read and reported
 *   (`poller.ts`, `usage.ts`, `api.limits.report`), and an idle login's token
 *   renewed (`renewal.ts`): the highest-risk part; the "Poll usage and renew
 *   tokens" setting turns it off (README).
 *
 * and Claude cloud sessions as sidebar rows (`cloud/`: `api.sessionSource`,
 * the accounts launcher and the `cloud_start` tool), which the "Claude cloud
 * sessions" setting turns off and which needs only "session-source" and
 * "secrets", not the rotation's members.
 *
 * The rotation's four members are offered to an extension installed as a
 * linked checkout only; on any other install `activate` says so in the status
 * line and the rotation does nothing (the cloud part checks its own features). The rules are `rotation.ts`, the moving is `rotator.ts`; this file
 * wires them to the api. Types come from `@prifly/extension-api` with
 * `import type`, so nothing of it is loaded at run time.
 */

import type { ExtensionApi, ExtensionModule } from "@prifly/extension-api";
import { cliUserAgent, parseVersion } from "./anthropic";
import { type CloudHandle, cloudOn, realSeams, startCloud } from "./cloud";
import { accountAction, accountChoices, pickAccountRow, type Unavailable } from "./cloud/launcher";
import { credentialIO } from "./credentials";
import { FreeResetsState, freeResetsItem } from "./freeResets";
import { EVERY_MS, loginsOf, UsagePoller } from "./poller";
import { mostRoom } from "./rotation";
import { POLL_MS, Rotator } from "./rotator";
import { readLogin } from "./usage";

/** The label of the option in the Accounts dialog's "Next session" select. */
export const CHOOSER_LABEL = "Most room (claude-plus)";

/** The manifest's `autoMove` setting; on when the host has no settings at all. */
function autoMoveOn(api: ExtensionApi): boolean {
  return api.settings?.["autoMove"] !== false;
}

/** The manifest's `pollUsage` setting: polling and renewal, on when the host has no settings. */
function pollUsageOn(api: ExtensionApi): boolean {
  return api.settings?.["pollUsage"] !== false;
}

/** The installed CLI's version from `claude --version`, once; "0.0.0" when it cannot be read. */
function cliVersion(): () => Promise<string> {
  let version: Promise<string> | null = null;
  return () => {
    version ??= (async () => {
      try {
        const child = Bun.spawn(["claude", "--version"], {
          stdout: "pipe",
          stderr: "ignore",
          windowsHide: true,
        });
        return parseVersion(await new Response(child.stdout).text()) ?? "0.0.0";
      } catch {
        return "0.0.0";
      }
    })();
    return version;
  };
}

/** The status line's parts, in the order they are said. */
type Part = "rotation" | "usage" | "cloud" | "cloudUsage";

/** The status line: each part's last words, side by side. */
function statusLine(api: ExtensionApi): (part: Part) => (text: string) => void {
  const parts: Record<Part, string> = { rotation: "", usage: "", cloud: "", cloudUsage: "" };
  return (part) => (text) => {
    parts[part] = text;
    api.status?.(
      [parts.rotation, parts.usage, parts.cloud, parts.cloudUsage]
        .filter((each) => each !== "")
        .join(" · "),
    );
  };
}

/** The `claude-cli/<version> (external, cli)` User-Agent, with the version read once. */
function cloudUserAgent(): () => Promise<string> {
  const version = cliVersion();
  return async () => cliUserAgent(await version());
}

/**
 * The free-resets status-bar item: what each poll read is kept here, and said
 * with `api.show` after each round and when the settings change. No item with
 * the polling setting off.
 */
function freeResetsLine(api: ExtensionApi) {
  const state = new FreeResetsState();
  return {
    record: (email: string, reset: Parameters<FreeResetsState["set"]>[1]) =>
      state.set(email, reset),
    render: () => {
      const item = pollUsageOn(api) ? freeResetsItem(state, Date.now()) : null;
      api.show({}, item === null ? [] : [item]);
    },
  };
}

type FreeResetsLine = ReturnType<typeof freeResetsLine>;

/** The usage poll over the real fetch and credential files; null where `api.limits` is missing. */
function usagePoller(
  api: ExtensionApi,
  status: (text: string) => void,
  freeResets: FreeResetsLine,
): UsagePoller | null {
  const limits = api.limits;
  if (limits === undefined) {
    status('Usage polling needs "limits-report" (install this as a linked checkout)');
    return null;
  }
  const version = cliVersion();
  const deps = {
    fetch: (url: string, init?: RequestInit) => fetch(url, init),
    io: credentialIO(),
    userAgent: async () => cliUserAgent(await version()),
  };
  return new UsagePoller({
    enabled: () => pollUsageOn(api),
    logins: () => loginsOf(api.accounts()),
    read: (configDir, now) => readLogin(deps, configDir, now),
    report: (email, reading) => limits.report(email, reading),
    freeReset: freeResets.record,
    roundDone: freeResets.render,
    status,
    log: (event, fields) => api.log(event, fields),
  });
}

type Say = (part: Part) => (text: string) => void;

/** The rotation and the usage poll; null (after saying why) where the host lacks what they need. */
function activateRotation(api: ExtensionApi, say: Say): Parts | null {
  const { onLimitHit, continueOn, accountChooser } = api;
  const missing =
    onLimitHit === undefined || continueOn === undefined || accountChooser === undefined
      ? "the linked-checkout APIs (install this as a linked checkout)"
      : api.features?.includes("rotation-facts") !== true
        ? 'the "rotation-facts" feature (prifly 1259b73f or later)'
        : null;
  if (
    missing !== null ||
    onLimitHit === undefined ||
    continueOn === undefined ||
    accountChooser === undefined
  ) {
    say("rotation")(`Needs ${missing ?? "prifly's linked-checkout APIs"}, see the README`);
    api.log("missing_api", {});
    return null;
  }
  const rotator = new Rotator({
    enabled: () => autoMoveOn(api),
    accounts: () => api.accounts(),
    sessions: () => api.sessions(),
    session: (id) => api.session(id),
    continueOn: (sessionId, accountId) => continueOn(sessionId, accountId),
    status: say("rotation"),
    log: (event, fields) => api.log(event, fields),
  });
  onLimitHit((hit) => {
    rotator.onHit(hit).catch((caught: unknown) => {
      api.log("hit_failed", { message: caught instanceof Error ? caught.message : String(caught) });
    });
  });
  accountChooser({
    label: CHOOSER_LABEL,
    // New sessions start on this host: its own logins only.
    choose: () => mostRoom(api.accounts(), { machine: null })?.account.id ?? null,
  });
  const freeResets = freeResetsLine(api);
  const poller = usagePoller(api, say("usage"), freeResets);
  const failed = (event: string) => (caught: unknown) => {
    api.log(event, { message: caught instanceof Error ? caught.message : String(caught) });
  };
  const timer = setInterval(() => rotator.poll().catch(failed("poll_failed")), POLL_MS);
  const usageTimer = setInterval(() => poller?.poll().catch(failed("usage_poll_failed")), EVERY_MS);
  poller?.poll().catch(failed("usage_poll_failed"));
  api.log("activated", { autoMove: autoMoveOn(api), pollUsage: pollUsageOn(api), pollMs: POLL_MS });
  return {
    show: () => {
      rotator.show();
      poller?.show();
      freeResets.render();
    },
    stop: () => {
      clearInterval(timer);
      clearInterval(usageTimer);
      api.show({}, []);
    },
  };
}

/** What a started part offers `activate`: re-say its status line, and stop. */
type Parts = { show: () => void; stop: () => void };

/** The cloud part when it is running, or why it is not: what the launcher answers from. */
let cloud: CloudHandle | Unavailable = { reason: "Cloud sessions have not started." };

export async function activate(api: ExtensionApi): Promise<() => void> {
  const say = statusLine(api);
  const rotation = activateRotation(api, say);
  const cloudWasOn = cloudOn(api);
  cloud = startCloud(api, realSeams(cloudUserAgent()), {
    cloud: say("cloud"),
    usage: say("cloudUsage"),
  });
  const started = cloud;
  api.onSettings?.(() => {
    rotation?.show();
    if (cloudOn(api) !== cloudWasOn)
      say("cloud")("Reload Claude plus to apply the cloud sessions setting");
    else if ("stop" in started) started.show();
  });
  return () => {
    rotation?.stop();
    if ("stop" in started) started.stop();
    cloud = { reason: "Cloud sessions have stopped." };
  };
}

export const choices: NonNullable<ExtensionModule["choices"]> = (_launchId, _query) =>
  accountChoices(cloud);

export const launch: NonNullable<ExtensionModule["launch"]> = (_launchId, key) =>
  pickAccountRow(cloud, key);

export const action: NonNullable<ExtensionModule["action"]> = (key, actionId) =>
  accountAction(cloud, key, actionId);
