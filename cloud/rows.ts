/**
 * What the sessions API returns, read tolerantly.
 *
 * Every status, bucket and worker state is an external enum that gains values
 * without notice, so an unfamiliar one must never throw: it is kept as the
 * string it is. Only what a decision cannot do without is required (an id).
 * Prifly's own port used zod for this; here the few fields are read by hand.
 */

/** The sessions API refused, or could not be reached. */
export class CloudApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "CloudApiError";
    this.status = status;
  }
}

export type Fields = Record<string, unknown>;

export function fieldsOf(value: unknown): Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

export type SessionSource = { url: string; revision: string };

/** One session as the control plane reports it. */
export type SessionRow = {
  id: string;
  title: string;
  status: string;
  status_bucket: string;
  worker_status: string;
  created_at: string;
  updated_at: string;
  /**
   * When the session last emitted a transcript event: the only clock on the
   * row that a WORKING session moves (`status_bucket` was measured going stale).
   */
  last_event_at: string;
  config: { model: string; sources: SessionSource[] };
  external_metadata: {
    last_served_model: string;
    /** What the session itself said when its last turn ended. */
    post_turn_summary: { status_category: string; needs_action: string };
    /** Why the sandbox never came up; `recoverable` arrives as the string "false", not a boolean. */
    last_init_error: { message: string; recoverable: string } | null;
    /** The tool call it is parked on; read by `permission.ts`. */
    pending_action: unknown;
  };
};

export function parseSessionRow(raw: unknown): SessionRow {
  const row = fieldsOf(raw);
  const id = textOf(row["id"]);
  if (id === "") throw new CloudApiError(0, "unreadable session row: it has no id");
  const config = fieldsOf(row["config"]);
  const meta = fieldsOf(row["external_metadata"]);
  const summary = fieldsOf(meta["post_turn_summary"]);
  const initError = meta["last_init_error"];
  const sources = Array.isArray(config["sources"]) ? config["sources"] : [];
  return {
    id,
    title: textOf(row["title"]),
    status: textOf(row["status"]),
    status_bucket: textOf(row["status_bucket"]),
    worker_status: textOf(row["worker_status"]),
    created_at: textOf(row["created_at"]),
    updated_at: textOf(row["updated_at"]),
    last_event_at: textOf(row["last_event_at"]),
    config: {
      model: textOf(config["model"]),
      sources: sources.map((source) => ({
        url: textOf(fieldsOf(source)["url"]),
        revision: textOf(fieldsOf(source)["revision"]),
      })),
    },
    external_metadata: {
      last_served_model: textOf(meta["last_served_model"]),
      post_turn_summary: {
        status_category: textOf(summary["status_category"]),
        needs_action: textOf(summary["needs_action"]),
      },
      last_init_error:
        typeof initError === "object" && initError !== null
          ? {
              message: textOf(fieldsOf(initError)["message"]),
              recoverable: textOf(fieldsOf(initError)["recoverable"]),
            }
          : null,
      pending_action: meta["pending_action"],
    },
  };
}

/** The listing's rows; a row with no id is left out rather than failing the others. */
export function parseListing(raw: unknown): SessionRow[] {
  const data = fieldsOf(raw)["data"];
  if (!Array.isArray(data)) return [];
  return data.flatMap((row) => (textOf(fieldsOf(row)["id"]) === "" ? [] : [parseSessionRow(row)]));
}

/**
 * One transcript event. The envelope is the API's; `payload` is Claude Code's
 * own stored-transcript line, handed on as it is. Four `event_type` values
 * were seen (assistant, user, attachment, system): an unfamiliar fifth has to
 * be ignorable, not fatal.
 */
export type SessionEvent = {
  event_id: string;
  event_type: string;
  created_at: string;
  is_compaction: boolean;
  payload: Fields;
};

export type EventsPage = { events: SessionEvent[]; nextCursor: string | null };

export function parseEventsPage(raw: unknown): EventsPage {
  const page = fieldsOf(raw);
  const data = Array.isArray(page["data"]) ? page["data"] : [];
  const cursor = page["next_cursor"];
  return {
    events: data.map((event) => {
      const row = fieldsOf(event);
      return {
        event_id: textOf(row["event_id"]),
        event_type: textOf(row["event_type"]),
        created_at: textOf(row["created_at"]),
        is_compaction: row["is_compaction"] === true,
        payload: fieldsOf(row["payload"]),
      };
    }),
    // The last page carries no `next_cursor` key at all, so absent reads as null.
    nextCursor: typeof cursor === "string" ? cursor : null,
  };
}

/** The session of a create answer (`{ session: row }`) or a read (`{ response_shape: row }`). */
export function parseEnvelope(raw: unknown, key: "session" | "response_shape"): SessionRow {
  return parseSessionRow(fieldsOf(raw)[key]);
}
