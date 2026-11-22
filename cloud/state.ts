/**
 * Cloud sessions as sidebar rows (`ExternalSessionInfo`).
 *
 * A cloud session is state on Anthropic's side and the API is the truth about
 * it, so nothing here caches a session's state: it is re-listed.
 */

import type { ExternalSessionInfo, ExternalSessionState } from "@prifly/extension-api";
import { blockedOn, pendingPermission, turnCategory } from "./permission";
import type { SessionRow } from "./rows";

/**
 * The longest a turn may go without an event before `working` is doubted:
 * `status_bucket` has sat on "working" for hours on a session doing nothing.
 */
export const STALE_TURN_MS = 30 * 60 * 1000;

/** claude.ai link for a session id (the API returns the `cse_` form). */
export function sessionUrl(sessionId: string): string {
  return `https://claude.ai/code/${sessionId.replace("cse_", "session_")}`;
}

/** Why this session's sandbox never came up; "" when it did, or when waiting could still help. */
export function initError(row: SessionRow): string {
  const error = row.external_metadata.last_init_error;
  if (error === null || error.recoverable !== "false") return "";
  return error.message;
}

/** The API's `status_bucket`, in the sidebar's words; each step outranks the next. */
const BUCKET_STATES: Record<string, ExternalSessionState> = {
  // Its own word for "there is something here for you to look at".
  review_ready: "waiting",
  completed: "idle",
  // The bucket a session parked on a permission or a question sits in.
  blocked: "waiting",
  // Nothing more will come of it: the sidebar has no error state.
  failed: "ended",
  archived: "ended",
  idle: "idle",
};

/**
 * What a cloud session is doing. Read in this order because each step
 * outranks the next, and every field was checked against live sessions.
 * `worker_status` appears nowhere: it reports "idle" for sessions that are
 * working and for long-dead archived ones; it carries no information.
 * `status_bucket` is an open enum, so an unfamiliar value lands on "idle"
 * rather than throwing: a bucket nobody has seen is still a session that must
 * appear in the list.
 */
export function cloudState(row: SessionRow, now: number): ExternalSessionState {
  // A sandbox that never came up reports `active`/`working` forever.
  if (initError(row) !== "") return "ended";
  // Only an `active` session can take another turn: an archived one answers
  // HTTP 409 `session_not_active`, the one unambiguous end of the line.
  if (row.status !== "" && row.status !== "active") return "ended";
  if (blockedOn(row) !== null) return "waiting";
  if (row.status_bucket === "working") return workingOrStale(row, now);
  return BUCKET_STATES[row.status_bucket] ?? "idle";
}

/**
 * A session the bucket calls `working`, checked against its own event clock.
 * The bucket is believed only while the session is actually emitting events;
 * past that the session's own end-of-turn report is asked instead, which is
 * exactly where it can be trusted: a session generating right now would have
 * a summary from its PREVIOUS turn, and a stale event clock rules that out.
 */
function workingOrStale(row: SessionRow, now: number): ExternalSessionState {
  const lastEvent = Date.parse(row.last_event_at);
  // No event clock at all is a session that has never run a turn: created
  // moments ago, the bucket is the only thing that has spoken.
  if (Number.isNaN(lastEvent)) return "working";
  if (now - lastEvent <= STALE_TURN_MS) return "working";
  return BUCKET_STATES[turnCategory(row)] ?? "idle";
}

function instantOf(iso: string, fallback: number): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? fallback : parsed;
}

const GITHUB = "https://github.com/";

/** The repository a session cloned, as the row's second line says it: "owner/name@main". */
export function repoLabel(row: SessionRow): string {
  const source = row.config.sources[0];
  if (source === undefined) return "";
  const repo = source.url.startsWith(GITHUB) ? source.url.slice(GITHUB.length) : source.url;
  return source.revision === "" ? repo : `${repo}@${source.revision}`;
}

/** A listed session as a sidebar row; `account` is the one that created it, whose token reads it. */
export function sessionInfo(row: SessionRow, now: number, account: string): ExternalSessionInfo {
  const served = row.external_metadata.last_served_model;
  const permission = pendingPermission(row);
  return {
    id: row.id,
    title: row.title === "" ? sessionUrl(row.id) : row.title,
    // A cloud session has no folder on this machine; the repository it cloned takes its place.
    cwd: repoLabel(row),
    state: cloudState(row, now),
    updatedAt: instantOf(row.last_event_at || row.updated_at, now),
    startedAt: instantOf(row.created_at, now),
    model: served !== "" ? served : row.config.model,
    url: sessionUrl(row.id),
    account,
    permission,
  };
}

/**
 * A row that is done: ended, or idle after a finished turn. Anything running,
 * and anything waiting for the reader (a permission, a question), stays.
 */
export function isFinished(row: SessionRow, now: number): boolean {
  if (blockedOn(row) !== null) return false;
  const state = cloudState(row, now);
  return state === "idle" || state === "ended";
}
