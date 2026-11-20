/**
 * prifly-ext-claude-plus: what prifly's product no longer does, as a private
 * extension for its developer. This part is account rotation:
 *
 * - at a limit, a session moves to the account with the most room
 *   (`api.onLimitHit`, `api.continueOn`);
 * - sessions already waiting at a limit move once another account has room
 *   (a poll of `api.accounts()`, which asks no network);
 * - new sessions can start on the account with the most room
 *   (`api.accountChooser`, the Accounts dialog's "Next session" select).
 *
 * The four members are offered to an extension installed as a linked checkout
 * only; on any other install `activate` says so in the status line and does
 * nothing. The rules are `rotation.ts`, the moving is `rotator.ts`; this file
 * wires them to the api. Types come from `@prifly/extension-api` with
 * `import type`, so nothing of it is loaded at run time.
 */

import type { ExtensionApi } from "@prifly/extension-api";
import { mostRoom } from "./rotation";
import { POLL_MS, Rotator } from "./rotator";

/** The label of the option in the Accounts dialog's "Next session" select. */
export const CHOOSER_LABEL = "Most room (claude-plus)";

/** The manifest's `autoMove` setting; on when the host has no settings at all. */
function autoMoveOn(api: ExtensionApi): boolean {
  return api.settings?.["autoMove"] !== false;
}

export async function activate(api: ExtensionApi): Promise<() => void> {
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
    api.status?.(`Needs ${missing ?? "prifly's linked-checkout APIs"}, see the README`);
    api.log("missing_api", {});
    return () => undefined;
  }
  const rotator = new Rotator({
    enabled: () => autoMoveOn(api),
    accounts: () => api.accounts(),
    sessions: () => api.sessions(),
    session: (id) => api.session(id),
    continueOn: (sessionId, accountId) => continueOn(sessionId, accountId),
    status: (text) => api.status?.(text),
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
  api.onSettings?.(() => rotator.show());
  const timer = setInterval(() => {
    rotator.poll().catch((caught: unknown) => {
      api.log("poll_failed", {
        message: caught instanceof Error ? caught.message : String(caught),
      });
    });
  }, POLL_MS);
  api.log("activated", { autoMove: autoMoveOn(api), pollMs: POLL_MS });
  return () => clearInterval(timer);
}
