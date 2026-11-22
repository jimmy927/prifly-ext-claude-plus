/**
 * What a cloud session is waiting for, and how an answer gets back to it.
 *
 * A parked tool-permission request is NOT in the event stream: it is reported
 * on the session itself, at `external_metadata.pending_action`, and answered
 * by posting the same `control_response` event the Allow button on claude.ai
 * sends. A session also blocks for a second reason: it asked the reader
 * something. That one has no request to answer, only `post_turn_summary`,
 * which says what it is waiting to hear.
 */

import type { ExternalPermission } from "@prifly/extension-api";
import { fieldsOf, type SessionRow, textOf } from "./rows";

/** As ODI's dispatcher reads it, which is the only shape ever seen in prod. */
export type PendingAction = {
  request_id: string;
  tool_use_id: string;
  tool_name: string;
  input: Record<string, unknown>;
};

/** The tool call this session is parked on, or null. */
export function pendingAction(row: SessionRow): PendingAction | null {
  const raw = fieldsOf(row.external_metadata.pending_action);
  const requestId = textOf(raw["request_id"]);
  if (requestId === "") return null;
  return {
    request_id: requestId,
    tool_use_id: textOf(raw["tool_use_id"]),
    tool_name: textOf(raw["tool_name"]),
    input: fieldsOf(raw["input"]),
  };
}

function parkedAt(row: SessionRow): number {
  const parsed = Date.parse(row.last_event_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** The permission card for the tool call the session is parked on, or null. */
export function pendingPermission(row: SessionRow): ExternalPermission | null {
  const action = pendingAction(row);
  if (action === null) return null;
  return {
    requestId: action.request_id,
    toolName: action.tool_name === "" ? "unknown" : action.tool_name,
    input: JSON.stringify(action.input, null, 2),
    // Read again on every poll, so not this moment: the session parked on the
    // request with its last event, which is what that stamp records.
    askedAt: parkedAt(row),
  };
}

/**
 * What the reader still owes this session; "" when nothing. The bucket alone
 * cannot say: `blocked` is the bucket of a session parked on a permission AND
 * of one that asked a question, and the question's text is only in the turn
 * summary.
 */
export function pendingQuestionText(row: SessionRow): string {
  return row.external_metadata.post_turn_summary.needs_action;
}

/** Whether this session waits on a person, and for what: a tool call or a question. */
export function blockedOn(row: SessionRow): "permission" | "question" | null {
  if (pendingAction(row) !== null) return "permission";
  if (row.status_bucket === "blocked" || pendingQuestionText(row) !== "") return "question";
  return null;
}

/**
 * What the session said about its own last turn; "" when it has not spoken.
 * Its own report, so it outlives a control-plane field going stale.
 */
export function turnCategory(row: SessionRow): string {
  return row.external_metadata.post_turn_summary.status_category;
}

/**
 * The event that answers a parked request. `updatedInput` is the call's own
 * input handed straight back: allowing means running what was asked for.
 *
 * The allow half is what ODI's dispatcher posts in production. The deny half
 * is written from the same envelope and has never been exercised against a
 * live session: the shape of a refusal is the one thing here nobody has seen
 * the server accept.
 */
export function controlResponse(action: PendingAction, allow: boolean): Record<string, unknown> {
  const response = allow
    ? { behavior: "allow", toolUseID: action.tool_use_id, updatedInput: action.input }
    : { behavior: "deny", toolUseID: action.tool_use_id, message: "denied from prifly" };
  return {
    type: "control_response",
    uuid: crypto.randomUUID(),
    response: { request_id: action.request_id, subtype: "success", response },
  };
}
