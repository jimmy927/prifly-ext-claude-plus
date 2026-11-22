/**
 * Connecting a Claude account, from the click to the stored credential.
 *
 * Two routes, and the first is the one people get. A loopback server takes
 * the code straight from the browser, so the reader only approves; the paste
 * flow is what is left when no port can be had, and what someone gets who
 * asks for it. The browser is opened with `api.openUrl`, the paste box is
 * `api.dialog`; tokens go to `api.secrets` through `CloudAccounts`.
 */

import type { Fetch } from "../anthropic";
import type { CloudAccounts } from "./accounts";
import { type Loopback, startLoopback } from "./loopback";
import {
  ClaudeLoginError,
  exchangeCode,
  exchangePasted,
  type LoginAttempt,
  type LoginMode,
  loginMode,
  MANUAL_REDIRECT_URI,
  newState,
  startLogin,
  type TokenResponse,
} from "./oauth";

export type LoginDeps = {
  fetch: Fetch;
  now: () => number;
  accounts: CloudAccounts;
  /** `api.openUrl`: true when the URL was handed to the reader's browser. */
  openUrl: (url: string) => Promise<boolean>;
  /** Shows the approval URL for the reader to open by hand; resolves when they dismiss it. */
  showUrl: (url: string) => Promise<void>;
  /** The paste box: the `code#state` the approval page showed, or null when cancelled. */
  askPaste: (url: string) => Promise<string | null>;
  /** The loopback server; a test hands in one that listens on nothing. */
  loopback?: (state: string) => Loopback | null;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
};

/** The outcome of one login, said to the reader. */
export type LoginResult =
  | { connected: true; accountEmail: string; message: string }
  | { connected: false; accountEmail: ""; message: string };

const failed = (message: string): LoginResult => ({ connected: false, accountEmail: "", message });

export class CloudLogin {
  private readonly deps: LoginDeps;
  private current: LoginAttempt | null = null;
  private loopback: Loopback | null = null;

  constructor(deps: LoginDeps) {
    this.deps = deps;
  }

  /**
   * Start a login and see it through. Only the newest attempt survives: an
   * authorization code is single use, and an older verifier left lying around
   * would let a stale code look valid. The abandoned attempt's port goes with
   * it rather than being held to a timeout.
   */
  async begin(requested: LoginMode): Promise<LoginResult> {
    this.loopback?.close();
    this.loopback = null;
    // The state is minted before the URL: the server has to be listening for
    // that exact value before anything can be sent to it.
    const state = newState();
    const loopback = requested === "paste" ? null : (this.deps.loopback ?? startLoopback)(state);
    const attempt = startLogin(loopback?.redirectUri ?? MANUAL_REDIRECT_URI, state);
    this.current = attempt;
    this.loopback = loopback;
    // The browser may answer before the wait below begins; a refusal is read there, not lost here.
    loopback?.code.catch(() => undefined);
    const mode = loginMode(attempt);
    const opened = await this.deps.openUrl(attempt.url);
    this.deps.log("cloud_login_started", { mode, browserOpened: opened });
    if (!opened) void this.deps.showUrl(attempt.url).catch(() => undefined);
    try {
      if (loopback !== null) return await this.waitForCallback(loopback, attempt);
      return await this.paste(attempt);
    } catch (error) {
      if (!(error instanceof ClaudeLoginError)) throw error;
      if (this.current !== attempt) return failed("The login was replaced by a newer one.");
      // Everything that reaches here is terminal: the code is spent, refused or was never issued.
      this.current = null;
      return failed(error.message);
    }
  }

  /** Wait for the browser to come home, then spend the code it brought. */
  private async waitForCallback(loopback: Loopback, attempt: LoginAttempt): Promise<LoginResult> {
    try {
      const code = await loopback.code;
      // A newer attempt is in progress; this approval is for a login the
      // reader walked away from, and its result would overwrite theirs.
      if (this.current !== attempt) return failed("The login was replaced by a newer one.");
      return await this.store(await exchangeCode(this.deps.fetch, code, attempt, this.deps.now()));
    } finally {
      if (this.loopback === loopback) this.loopback = null;
    }
  }

  /** Finish a paste-mode login with the code the approval page showed. */
  private async paste(attempt: LoginAttempt): Promise<LoginResult> {
    const pasted = await this.deps.askPaste(attempt.url);
    if (pasted === null) {
      this.current = null;
      return failed("The login was cancelled.");
    }
    if (this.current !== attempt) return failed("The login was replaced by a newer one.");
    return this.store(await exchangePasted(this.deps.fetch, pasted, attempt, this.deps.now()));
  }

  /**
   * Keep the tokens and make the account the selected one. Selecting here and
   * not in `saveTokens`: a login is the reader choosing an account, while a
   * token refresh must never move the selection.
   */
  private async store(parsed: TokenResponse): Promise<LoginResult> {
    const saved = await this.deps.accounts.saveTokens(parsed, null);
    await this.deps.accounts.select(saved.id);
    this.current = null;
    this.deps.log("cloud_login_connected", { account: saved.accountEmail });
    return {
      connected: true,
      accountEmail: saved.accountEmail,
      message: `Connected ${saved.accountEmail || "a Claude account"} for cloud sessions.`,
    };
  }
}
