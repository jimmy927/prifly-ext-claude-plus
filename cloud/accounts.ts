/**
 * The Claude accounts connected for cloud sessions, and the token a cloud
 * call goes out with.
 *
 * Several accounts may be connected at once; exactly one is the one new
 * sessions are created as when nothing names one, and selection never moves
 * work in flight, because only the token that created a session can read it
 * back.
 *
 * Unlike prifly's own port of this (SQLite, plain text), every account is a
 * JSON value in `api.secrets`, which seals it with the vault's device key:
 * `cloud.account.<id>`, plus `cloud.selected` (an id), `cloud.listed` (ids
 * of accounts whose first listing was filed) and `cloud.hidden` (session ids
 * hidden by that filing).
 */

import { randomUUID } from "node:crypto";
import type { ExtensionSecretsApi } from "@prifly/extension-api";
import type { Fetch } from "../anthropic";
import { ClaudeLoginError, REFRESH_MARGIN_MS, refreshTokens, type TokenResponse } from "./oauth";

const ACCOUNT_PREFIX = "cloud.account.";
const SELECTED_KEY = "cloud.selected";

/** One connected account, as it is stored. */
export type CloudCredential = {
  id: string;
  accountEmail: string;
  organizationUuid: string;
  token: string;
  refreshToken: string;
  expiresAt: number | null;
  /** The cloud environment last chosen for this account's sessions; "" before one. */
  environmentId: string;
  /** When Anthropic refused the refresh token for good; null while the login works. */
  needsSignInAt: number | null;
};

/** What a call to the sessions API needs: a live token, and whose it is. */
export type CloudAuth = {
  credential: CloudCredential;
  token: string;
  organizationUuid: string;
};

export type AccountDeps = { fetch: Fetch; now: () => number };

/** Whether a refresh failure is the one that can never succeed again: the refresh token is dead. */
export function isDeadRefresh(error: unknown): boolean {
  return error instanceof ClaudeLoginError && error.oauthError === "invalid_grant";
}

function parseCredential(raw: string | null): CloudCredential | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<CloudCredential>;
    if (typeof value.id !== "string" || typeof value.token !== "string") return null;
    return {
      id: value.id,
      accountEmail: value.accountEmail ?? "",
      organizationUuid: value.organizationUuid ?? "",
      token: value.token,
      refreshToken: value.refreshToken ?? "",
      expiresAt: value.expiresAt ?? null,
      environmentId: value.environmentId ?? "",
      needsSignInAt: value.needsSignInAt ?? null,
    };
  } catch {
    return null;
  }
}

/** A token reply laid over the row it renews; identity fields only when the reply carries them. */
function merged(
  parsed: TokenResponse,
  previous: CloudCredential | null,
  fallbackId: string,
): CloudCredential {
  return {
    id: previous?.id ?? fallbackId,
    accountEmail: parsed.accountEmail === "" ? (previous?.accountEmail ?? "") : parsed.accountEmail,
    organizationUuid:
      parsed.organizationUuid === "" ? (previous?.organizationUuid ?? "") : parsed.organizationUuid,
    token: parsed.accessToken,
    refreshToken: parsed.refreshToken === "" ? (previous?.refreshToken ?? "") : parsed.refreshToken,
    expiresAt: parsed.expiresAt,
    environmentId: previous?.environmentId ?? "",
    // Tokens that just arrived are the proof the account can sign in.
    needsSignInAt: null,
  };
}

export class CloudAccounts {
  private readonly secrets: ExtensionSecretsApi;
  private readonly deps: AccountDeps;
  /** A refresh in flight per account: a refresh token is single use, so two must never race. */
  private readonly refreshing = new Map<string, Promise<CloudAuth>>();
  private writes: Promise<void> = Promise.resolve();

  constructor(secrets: ExtensionSecretsApi, deps: AccountDeps) {
    this.secrets = secrets;
    this.deps = deps;
  }

  /** Every connected account, by email so the list holds still. */
  async list(): Promise<CloudCredential[]> {
    const found: CloudCredential[] = [];
    for (const key of await this.secrets.keys(ACCOUNT_PREFIX)) {
      const credential = parseCredential(await this.secrets.get(key));
      if (credential !== null) found.push(credential);
    }
    return found.sort((a, b) => a.accountEmail.localeCompare(b.accountEmail));
  }

  async get(id: string): Promise<CloudCredential | null> {
    return parseCredential(await this.secrets.get(`${ACCOUNT_PREFIX}${id}`));
  }

  /** The accounts a listing may ask: those whose login Anthropic has not refused for good. */
  async listable(): Promise<CloudCredential[]> {
    return (await this.list()).filter((row) => row.needsSignInAt === null);
  }

  /** The credential of the account with this email, or null. */
  async byEmail(email: string): Promise<CloudCredential | null> {
    const wanted = email.trim().toLowerCase();
    return (await this.list()).find((row) => row.accountEmail.toLowerCase() === wanted) ?? null;
  }

  /** The account new cloud sessions are created as: the selected one, else the first listable. */
  async selected(): Promise<CloudCredential | null> {
    const id = await this.secrets.get(SELECTED_KEY);
    const rows = await this.listable();
    return rows.find((row) => row.id === id) ?? rows[0] ?? null;
  }

  async select(id: string): Promise<void> {
    await this.secrets.set(SELECTED_KEY, id);
  }

  private async write(credential: CloudCredential): Promise<void> {
    await this.secrets.set(`${ACCOUNT_PREFIX}${credential.id}`, JSON.stringify(credential));
  }

  /**
   * Store a token reply against the account that authorized it, keyed on
   * (email, organization): approving an account already connected refreshes
   * its row rather than adding a twin. Identity fields are only written when
   * the reply carries them; a refresh reissues credentials without repeating
   * whose they are.
   */
  saveTokens(parsed: TokenResponse, existing: CloudCredential | null): Promise<CloudCredential> {
    return this.serial(() => this.saveNow(parsed, existing));
  }

  private async saveNow(
    parsed: TokenResponse,
    existing: CloudCredential | null,
  ): Promise<CloudCredential> {
    const all = await this.list();
    // The row as it is now: a refresh for an account removed meanwhile must not bring it back.
    const current = existing === null ? null : all.find((row) => row.id === existing.id);
    const previous =
      existing === null
        ? (all.find(
            (row) =>
              row.accountEmail === parsed.accountEmail &&
              row.organizationUuid === parsed.organizationUuid,
          ) ?? null)
        : (current ?? null);
    const row = merged(parsed, previous, existing?.id ?? randomUUID());
    if (existing !== null && current === undefined) return row;
    await this.write(row);
    // The first account connected is the selected one; a spare never steals the selection.
    if (all.length === 0 || (await this.secrets.get(SELECTED_KEY)) === null) {
      await this.select(row.id);
    }
    return row;
  }

  /** Forget one login and its tokens. */
  remove(id: string): Promise<void> {
    return this.serial(async () => {
      await this.secrets.set(`${ACCOUNT_PREFIX}${id}`, null);
      if ((await this.secrets.get(SELECTED_KEY)) === id) {
        await this.secrets.set(SELECTED_KEY, null);
      }
    });
  }

  /**
   * Every read-modify-write of a stored row goes through this one chain: two
   * at once would lose one's change, and a lost refresh token (the spent one
   * written back over the new) is a login the reader has to redo.
   */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private update(id: string, change: Partial<CloudCredential>): Promise<void> {
    return this.serial(async () => {
      const row = await this.get(id);
      if (row !== null) await this.write({ ...row, ...change });
    });
  }

  /** Remember that this account's refresh token is dead, so it is asked no more. */
  markNeedsSignIn(id: string): Promise<void> {
    return this.update(id, { needsSignInAt: this.deps.now() });
  }

  saveEnvironmentId(id: string, environmentId: string): Promise<void> {
    return this.update(id, { environmentId });
  }

  /**
   * A usable token for one account, refreshed if it is near expiry. The
   * caller names the account: which one a call belongs to is never decided
   * here, because a session in flight is owed the account that created it.
   */
  authFor(credential: CloudCredential): Promise<CloudAuth> {
    const running = this.refreshing.get(credential.id);
    if (running !== undefined) return running;
    const next = this.resolve(credential).finally(() => this.refreshing.delete(credential.id));
    this.refreshing.set(credential.id, next);
    return next;
  }

  private async resolve(stale: CloudCredential): Promise<CloudAuth> {
    // Read again: a refresh since the caller listed it rewrote the row.
    const credential = (await this.get(stale.id)) ?? stale;
    const name = credential.accountEmail || credential.id;
    if (credential.token === "") {
      throw new ClaudeLoginError(`Claude account ${name} has no token: reconnect it`, true);
    }
    if (credential.needsSignInAt !== null) {
      throw new ClaudeLoginError(`Claude account ${name} must be signed in again`, true);
    }
    const now = this.deps.now();
    const due =
      credential.refreshToken !== "" &&
      credential.expiresAt !== null &&
      now >= credential.expiresAt - REFRESH_MARGIN_MS;
    if (!due) {
      return { credential, token: credential.token, organizationUuid: credential.organizationUuid };
    }
    let parsed: TokenResponse;
    try {
      parsed = await refreshTokens(this.deps.fetch, credential.refreshToken, now);
    } catch (error) {
      if (isDeadRefresh(error)) await this.markNeedsSignIn(credential.id);
      throw error;
    }
    const saved = await this.saveTokens(parsed, credential);
    return { credential: saved, token: saved.token, organizationUuid: saved.organizationUuid };
  }
}
