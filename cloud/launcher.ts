/**
 * The "Claude cloud accounts" launcher: where an account is added and
 * removed. Its rows are the connected accounts, each with a menu (use for new
 * cloud sessions, remove), and two rows that add one: through the browser
 * (the loopback redirect) or by pasting the code the approval page shows.
 * Picking an add row returns no prompt, so the chooser stays open and says
 * how it went (`Launch.message`).
 */

import type { Launch, LaunchChoice } from "@prifly/extension-api";
import type { CloudAccounts } from "./accounts";
import type { CloudLogin } from "./login";

export const ACCOUNTS_LAUNCHER = "cloudAccounts";

const ADD = "add";
const ADD_PASTE = "add-paste";
const ACCOUNT_PREFIX = "account:";
const OFF = "off";

const RISK =
  "Uses Claude Code's OAuth client id outside Claude Code: ban risk on this account (README).";

/** What the launcher needs of the running cloud part; `null` when it is off or unavailable. */
export type AccountsHandle = {
  accounts: CloudAccounts;
  login: CloudLogin;
  /** The sessions changed: prifly lists them again. */
  refresh: () => void;
};

/** What a launcher says when the cloud part is not running, and why. */
export type Unavailable = { reason: string };

export async function accountChoices(
  handle: AccountsHandle | Unavailable,
): Promise<LaunchChoice[]> {
  if ("reason" in handle) {
    return [{ key: OFF, title: "Cloud sessions are not running", detail: handle.reason }];
  }
  const selected = await handle.accounts.selected();
  const rows: LaunchChoice[] = (await handle.accounts.list()).map((credential) => ({
    key: `${ACCOUNT_PREFIX}${credential.id}`,
    title: credential.accountEmail || credential.id,
    detail:
      credential.needsSignInAt !== null
        ? "Sign in again: Claude refused the saved login"
        : selected?.id === credential.id
          ? "Connected. New cloud sessions start as this account."
          : "Connected",
    tone: credential.needsSignInAt !== null ? "critical" : "good",
    actions: [
      {
        id: "select",
        label: "Use for new cloud sessions",
        disabled: selected?.id === credential.id,
      },
      {
        id: "remove",
        label: "Remove",
        destructive: true,
        confirm: `Remove ${credential.accountEmail || "this account"}? Its cloud sessions can no longer be read until it is added again.`,
      },
    ],
  }));
  return [
    ...rows,
    { key: ADD, title: "Add a Claude account…", detail: `Approve in the browser. ${RISK}` },
    {
      key: ADD_PASTE,
      title: "Add a Claude account by pasting the code…",
      detail: `For a browser that cannot reach this machine. ${RISK}`,
    },
  ];
}

/** Picking a row: an add row logs in; an account row only says what its menu does. */
export async function pickAccountRow(
  handle: AccountsHandle | Unavailable,
  key: string,
): Promise<Launch> {
  if ("reason" in handle) return { prompt: "", message: handle.reason };
  if (key === ADD || key === ADD_PASTE) {
    const result = await handle.login.begin(key === ADD ? "browser" : "paste");
    handle.refresh();
    return { prompt: "", message: result.message };
  }
  return { prompt: "", message: "Use the row's menu to select or remove this account." };
}

/** An account row's menu: select it for new sessions, or remove it. */
export async function accountAction(
  handle: AccountsHandle | Unavailable,
  key: string,
  actionId: string,
): Promise<string> {
  if ("reason" in handle) return handle.reason;
  const id = key.startsWith(ACCOUNT_PREFIX) ? key.slice(ACCOUNT_PREFIX.length) : "";
  const credential = id === "" ? null : await handle.accounts.get(id);
  if (credential === null) return "That account is already gone.";
  const name = credential.accountEmail || "the account";
  if (actionId === "remove") {
    await handle.accounts.remove(id);
    handle.refresh();
    return `Removed ${name}. Its cloud sessions leave the sidebar.`;
  }
  if (actionId === "select") {
    await handle.accounts.select(id);
    return `New cloud sessions start as ${name}.`;
  }
  return `Nothing to do for ${actionId}.`;
}
