/**
 * Which cloud environment a new session goes to.
 *
 * `GET /v1/environments` lists more than cloud environments: Remote Control
 * registers a "bridge" entry for each of the reader's own machines there, and
 * a session created against one is sent to that machine, not to a sandbox.
 * Claude Code's rule (cloud-environments docs, "The Default environment") is
 * what this file mirrors: the `/remote-env` pick, else the Anthropic-hosted
 * environment, else the first one that is not a bridge.
 *
 * Pure: the caller reads the list and the setting, this decides.
 */

import { fieldsOf, textOf } from "./rows";

export type EnvironmentKind = "bridge" | "anthropic_cloud" | "other";

export type EnvironmentChoice = { id: string; name: string; kind: EnvironmentKind };

/**
 * The first string the row gives for what it is, lower-cased. A real row is
 * `{id, type: "environment", name, state, archived_at, config: {type:
 * "anthropic_cloud", ...}}`: the kind is `config.type`, and the top-level
 * `type` is always "environment". Claude Code's own `kind` and
 * `environment_kind` are read as fallbacks.
 */
function kindWord(row: Record<string, unknown>): string {
  for (const value of [fieldsOf(row["config"])["type"], row["kind"], row["environment_kind"]]) {
    if (typeof value === "string" && value !== "") return value.toLowerCase();
  }
  return "";
}

function environmentKind(row: Record<string, unknown>): EnvironmentKind {
  const word = kindWord(row);
  return word === "bridge" || word === "anthropic_cloud" ? word : "other";
}

/** An archived row, or one whose state says anything but "active" ("active" on every row seen), is not usable. */
function isLive(row: Record<string, unknown>): boolean {
  const archived = row["archived_at"];
  const state = row["state"];
  return (
    (archived === undefined || archived === null) && (state === undefined || state === "active")
  );
}

/** The listing's live rows, bridge entries included: dropping them is `usableEnvironments`'s job. Null when it is no listing. */
export function parseEnvironmentRows(raw: unknown): EnvironmentChoice[] | null {
  const data = fieldsOf(raw)["data"];
  if (!Array.isArray(data)) return null;
  return data
    .map(fieldsOf)
    .filter((row) => textOf(row["id"]) !== "" && isLive(row))
    .map((row) => ({
      id: textOf(row["id"]),
      name: textOf(row["name"]),
      kind: environmentKind(row),
    }));
}

export function usableEnvironments(rows: readonly EnvironmentChoice[]): EnvironmentChoice[] {
  return rows.filter((row) => row.kind !== "bridge");
}

/**
 * `remote.defaultEnvironmentId` from a settings file's text. A missing,
 * half-written or non-JSON file names nothing, which is what Claude Code
 * would make of it too.
 */
export function configuredEnvironmentId(settingsText: string | null): string {
  if (settingsText === null) return "";
  try {
    const remote = fieldsOf(fieldsOf(JSON.parse(settingsText))["remote"]);
    return textOf(remote["defaultEnvironmentId"]);
  } catch (error) {
    if (error instanceof SyntaxError) return "";
    throw error;
  }
}

/**
 * The environment to use: the configured default when it is usable, else the
 * Anthropic-hosted one, else the first usable. Null when nothing is usable.
 * A configured id that is a bridge entry or no longer listed is passed over,
 * never sent.
 */
export function chooseEnvironment(
  rows: readonly EnvironmentChoice[],
  configuredId: string,
): EnvironmentChoice | null {
  const usable = usableEnvironments(rows);
  return (
    usable.find((row) => configuredId !== "" && row.id === configuredId) ??
    usable.find((row) => row.kind === "anthropic_cloud") ??
    usable[0] ??
    null
  );
}
