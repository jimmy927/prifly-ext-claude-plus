/**
 * The plan limits of cloud logins that no local login shares an email with:
 * read with the cloud login's own token (refreshed when near expiry) through
 * the sessions client's pace and 429 backoff, and parsed by the same code as
 * the CLI logins' (`anthropic.ts`). An account with a local login is skipped:
 * its bars come from `poller.ts`, and no account is asked about twice.
 *
 * It is the same poll as `poller.ts` (five minutes, doubling after each
 * failure up to half an hour) with the cloud credential's id where a folder
 * would be, and reports with `api.limits.report`, per account. The "Poll
 * usage and renew tokens" setting turns it off with the other.
 */

import type { AccountInfo, LimitsReading } from "@prifly/extension-api";
import { freeResetOf, limitsOf, NO_OAUTH, organizationRefusal, usageRefusal } from "../anthropic";
import { type Login, type PollerDeps, UsagePoller } from "../poller";
import type { LoginRead } from "../usage";
import type { CloudAccounts, CloudCredential } from "./accounts";
import { ClaudeLoginError } from "./oauth";
import { CloudApiError } from "./rows";
import type { SessionApi } from "./session-api";

const failed = (error: string, refused = false): LoginRead => ({
  kind: "failed",
  error,
  refused,
  signedOut: false,
});

/** Why Anthropic will never answer this login, or "" for a failure that can pass. */
export function refusalOf(error: unknown): string {
  if (error instanceof CloudApiError && error.status === 403) {
    if (organizationRefusal(error.message) !== "" || error.message.includes("oauth_not_allowed")) {
      return NO_OAUTH;
    }
  }
  if (error instanceof ClaudeLoginError && error.restartRequired) {
    return "Anthropic no longer accepts this login's token; log in to it again.";
  }
  return "";
}

/** One cloud login's limits as a read; never throws: a failure is a `failed` read. */
export async function readCloudUsage(
  accounts: CloudAccounts,
  api: SessionApi,
  credentialId: string,
  now: number,
): Promise<LoginRead> {
  const credential = await accounts.get(credentialId);
  if (credential === null) return failed("the cloud login is gone");
  try {
    const body = await api.fetchAccountUsage(await accounts.authFor(credential));
    const reading: LimitsReading = {
      limits: limitsOf(body),
      readAt: now,
      freeResets: freeResetOf(body),
    };
    return { kind: "read", reading };
  } catch (error) {
    const refused = refusalOf(error);
    if (refused !== "") return failed(refused, true);
    if (error instanceof CloudApiError) return failed(usageRefusal(error.status));
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/** The cloud logins to poll: those with no local login of the same email. */
export function cloudLogins(
  credentials: readonly CloudCredential[],
  local: readonly AccountInfo[],
): Login[] {
  const have = new Set(
    local
      .filter((account) => account.machineId === null && account.configDir !== null)
      .map((account) => account.email.toLowerCase()),
  );
  return credentials
    .filter((row) => row.accountEmail !== "" && !have.has(row.accountEmail.toLowerCase()))
    .map((row) => ({
      email: row.accountEmail,
      // The poller's key for where to read: a cloud login is read by its credential id.
      configDir: row.id,
      refused: row.needsSignInAt !== null,
    }));
}

export type CloudUsageDeps = {
  accounts: CloudAccounts;
  api: SessionApi;
  local: () => AccountInfo[];
  enabled: () => boolean;
  report: (email: string, reading: LimitsReading) => void;
  status: (text: string) => void;
  log: PollerDeps["log"];
  now: () => number;
};

export class CloudUsage {
  private readonly deps: CloudUsageDeps;
  private readonly poller: UsagePoller;
  private logins: Login[] = [];

  constructor(deps: CloudUsageDeps) {
    this.deps = deps;
    this.poller = new UsagePoller({
      enabled: deps.enabled,
      logins: () => this.logins,
      read: (credentialId, now) => readCloudUsage(deps.accounts, deps.api, credentialId, now),
      report: deps.report,
      status: (text) => deps.status(text === "" ? "" : `Cloud: ${text}`),
      log: deps.log,
      now: deps.now,
      none: "no cloud login without a local one",
    });
  }

  show(): void {
    this.poller.show();
  }

  /** One round: the connected logins are read from `api.secrets` first, since either list moves. */
  async poll(): Promise<void> {
    if (!this.deps.enabled()) return;
    this.logins = cloudLogins(await this.deps.accounts.listable(), this.deps.local());
    await this.poller.poll();
  }
}
