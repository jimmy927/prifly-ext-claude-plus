/**
 * An account listed for the first time keeps its finished sessions out of
 * the sidebar.
 *
 * Every connected account is listed, so connecting one would otherwise pour
 * months of old sessions into the sidebar. Prifly's own port filed those in
 * its archive; a session source has no way to archive a row on prifly's side,
 * so they are not listed instead (`cloud.hidden`, the ids). This applies only
 * to the rows of an account's first-ever listing and never to a row already
 * shown: a second listing of the same account hides nothing, and a session
 * that turns finished later stays where it is.
 *
 * Which accounts have been listed is `cloud.listed` (credential ids). An
 * account whose listing failed has not been listed, and is not written down.
 */

import type { ExtensionSecretsApi } from "@prifly/extension-api";

const LISTED_KEY = "cloud.listed";
const HIDDEN_KEY = "cloud.hidden";
/** Old hidden ids are dropped past this: a session that old is long out of the listing. */
const MAX_HIDDEN = 5_000;

/** One listed session: its account's credential id, its id, whether it is done. */
export type ListedRow = { accountId: string; id: string; finished: boolean };

/** What a listing pass decided: the new list of listed accounts and the session ids to hide. */
export type FirstListingPlan = { listed: Set<string>; hide: string[] };

/**
 * Pure: given what was written down (`known`), the accounts whose listing came
 * back now and the listed rows, decide what to hide and what to write down.
 */
export function planFirstListings(
  known: ReadonlySet<string>,
  listedNow: readonly string[],
  rows: readonly ListedRow[],
): FirstListingPlan {
  const listed = new Set(known);
  const hide: string[] = [];
  for (const accountId of listedNow) {
    if (listed.has(accountId)) continue;
    listed.add(accountId);
    for (const row of rows) if (row.accountId === accountId && row.finished) hide.push(row.id);
  }
  return { listed, hide };
}

async function readIds(secrets: ExtensionSecretsApi, key: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse((await secrets.get(key)) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    // Not JSON: treated as none, and the next write replaces it.
    return [];
  }
}

export class FirstListing {
  private readonly secrets: ExtensionSecretsApi;

  constructor(secrets: ExtensionSecretsApi) {
    this.secrets = secrets;
  }

  /**
   * Apply a listing pass and answer the session ids that stay out of the
   * sidebar (this pass's and every earlier one's).
   */
  async apply(listedNow: readonly string[], rows: readonly ListedRow[]): Promise<Set<string>> {
    const known = new Set(await readIds(this.secrets, LISTED_KEY));
    const hidden = await readIds(this.secrets, HIDDEN_KEY);
    const plan = planFirstListings(known, listedNow, rows);
    if (plan.listed.size !== known.size) {
      await this.secrets.set(LISTED_KEY, JSON.stringify([...plan.listed]));
    }
    if (plan.hide.length === 0) return new Set(hidden);
    const all = [...new Set([...hidden, ...plan.hide])].slice(-MAX_HIDDEN);
    await this.secrets.set(HIDDEN_KEY, JSON.stringify(all));
    return new Set(all);
  }
}
