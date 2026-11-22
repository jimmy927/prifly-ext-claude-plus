/**
 * The cloud sessions as prifly's session source (`api.sessionSource`).
 *
 * Every connected account is listed, each row names the account that created
 * it, and that account's token is what every later call on the session uses:
 * a session can only be read or written by the account that created it. The
 * owner is learnt from the listings (each row an account returns is that
 * account's); the map lives in memory and is rebuilt by every listing, and a
 * session created here is recorded at creation, before any listing saw it.
 *
 * One account that cannot be read leaves the others' sessions standing: a
 * dead token must not decide what the rest of the sidebar shows.
 */

import type {
  ExternalPermissionDecision,
  ExternalSessionInfo,
  ExternalSessionStart,
  SessionSource,
} from "@prifly/extension-api";
import type { CloudAccounts, CloudAuth, CloudCredential } from "./accounts";
import type { FirstListing } from "./first-listing";
import { Follower, type FollowRead, POLL_MS } from "./follow";
import { ClaudeLoginError } from "./oauth";
import { controlResponse, pendingAction } from "./permission";
import { CloudApiError, type SessionRow } from "./rows";
import type { SessionApi } from "./session-api";
import { type CloudChoice, type StartDeps, type StartedSession, startCloudSession } from "./start";
import { isFinished, sessionInfo } from "./state";
import type { CloudTranscripts } from "./transcript";

export type SourceDeps = {
  accounts: CloudAccounts;
  api: SessionApi;
  transcripts: CloudTranscripts;
  firstListing: FirstListing;
  /** `api.sessionSourceChanged`. */
  changed: (id?: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  readClaudeSettings: () => Promise<string | null>;
  /** The model a start without one runs: the `cloudModel` setting. */
  model: () => string;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
  /** Milliseconds between two reads of a followed session; tests pass 0. */
  pollMs?: number;
};

/** A listed session and the credential that listed it. */
type OwnedRow = { row: SessionRow; credential: CloudCredential };

/** What a failed cloud read may be: reported and carried past, never raised at a caller assembling a sidebar. */
function isReadFailure(error: unknown): error is CloudApiError | ClaudeLoginError {
  return error instanceof CloudApiError || error instanceof ClaudeLoginError;
}

export class CloudSessions {
  private readonly deps: SourceDeps;
  /** Session id to the id of the credential that created it. */
  private readonly owners = new Map<string, string>();
  private readonly follower: Follower;

  constructor(deps: SourceDeps) {
    this.deps = deps;
    this.follower = new Follower({
      read: (id) => this.followRead(id),
      changed: (id) => deps.changed(id),
      sleep: deps.sleep,
      now: deps.now,
      pollMs: deps.pollMs ?? POLL_MS,
      log: deps.log,
    });
  }

  /** Every connected account's sessions, each row with its owner, deduped by session id (the first account that lists one keeps it). */
  private async listOwned(): Promise<{ rows: OwnedRow[]; listed: string[] }> {
    const seen = new Set<string>();
    const rows: OwnedRow[] = [];
    const listed: string[] = [];
    for (const credential of await this.deps.accounts.listable()) {
      try {
        const auth = await this.deps.accounts.authFor(credential);
        const found = await this.deps.api.listSessions(auth);
        listed.push(credential.id);
        for (const row of found) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          this.owners.set(row.id, credential.id);
          rows.push({ row, credential: auth.credential });
        }
      } catch (error) {
        if (!isReadFailure(error)) throw error;
        this.deps.log("cloud_list_failed", {
          account: credential.accountEmail,
          error: error.message.slice(0, 200),
        });
      }
    }
    return { rows, listed };
  }

  /** Every account's sessions as rows, less the first listings' finished ones. */
  async list(): Promise<ExternalSessionInfo[]> {
    const now = this.deps.now();
    const { rows, listed } = await this.listOwned();
    const hidden = await this.deps.firstListing.apply(
      listed,
      rows.map(({ row, credential }) => ({
        accountId: credential.id,
        id: row.id,
        finished: isFinished(row, now),
      })),
    );
    return rows
      .filter(({ row }) => !hidden.has(row.id))
      .map(({ row, credential }) => sessionInfo(row, now, credential.accountEmail));
  }

  /**
   * The live token of the account that created `sessionId`. A session nobody
   * has listed yet costs one listing; if no connected account lists it then,
   * the error says so rather than trying another account's token, which could
   * never read it.
   */
  private async ownerAuth(sessionId: string): Promise<CloudAuth> {
    let credential = await this.ownerCredential(sessionId);
    if (credential === null) {
      await this.listOwned();
      credential = await this.ownerCredential(sessionId);
    }
    if (credential === null) {
      throw new CloudApiError(
        0,
        `no connected Claude account owns cloud session ${sessionId}: connect the account that created it`,
      );
    }
    return this.deps.accounts.authFor(credential);
  }

  private async ownerCredential(sessionId: string): Promise<CloudCredential | null> {
    const id = this.owners.get(sessionId);
    return id === undefined ? null : this.deps.accounts.get(id);
  }

  /** The extension is stopping: no poll goes on. */
  stop(): void {
    this.follower.stop();
  }

  /** Whether a poll of this session is running now (`follow.ts`). */
  following(id: string): boolean {
    return this.follower.isFollowing(id);
  }

  /** Claude Code's lines for the session; one that works is followed from now on. */
  async transcript(id: string): Promise<unknown[]> {
    const view = await this.deps.transcripts.read(await this.ownerAuth(id), id);
    if (view.turn.working) void this.follower.follow(id);
    return view.lines;
  }

  /** A read for the follow loop: the API refusing once is skipped, no account able to read it ends the loop. */
  private async followRead(id: string): Promise<FollowRead | null | "stop"> {
    try {
      const view = await this.deps.transcripts.read(await this.ownerAuth(id), id);
      const mark = `${view.turn.events}|${view.row.status_bucket}|${view.permissionRequest ?? ""}`;
      return { mark, turn: view.turn };
    } catch (error) {
      if (error instanceof ClaudeLoginError) return "stop";
      // Anything else ends the loop, logged by the follower.
      if (!(error instanceof CloudApiError)) throw error;
      // A 429 or a 5xx passes; the next read is the retry, and the deadline ends it.
      this.deps.log("follow_read_failed", {
        session: id.slice(0, 12),
        error: error.message.slice(0, 200),
      });
      return null;
    }
  }

  /**
   * Give a cloud session another turn. An archived session answers 409
   * `session_not_active`, the honest end of the line: the error reaches the
   * reader as itself.
   */
  async prompt(id: string, text: string): Promise<void> {
    const auth = await this.ownerAuth(id);
    const before = this.deps.transcripts.promptsHeld(id);
    // Noted before it goes: its echo comes back as a peer's.
    this.deps.transcripts.notePosted(id, text);
    await this.deps.api.sendUserMessage(auth, id, text);
    void this.follower.follow(id, { promptsBefore: before });
    this.deps.changed(id);
  }

  /**
   * Answer the permission a cloud session is parked on. The request is re-read
   * from the session rather than taken from whatever the window last saw: an
   * answer carries the tool call's own id and input back, and a stale copy
   * would allow a call the session is no longer making. A `requestId` that no
   * longer matches means somebody already answered it, from here or from
   * claude.ai, so it is simply not sent.
   */
  async answerPermission(
    id: string,
    requestId: string,
    decision: ExternalPermissionDecision,
  ): Promise<void> {
    const auth = await this.ownerAuth(id);
    const action = pendingAction(await this.deps.api.fetchSession(auth, id));
    if (action === null || action.request_id !== requestId) {
      this.deps.log("permission_gone", { session: id.slice(0, 12), requestId });
      return;
    }
    await this.deps.api.postSessionEvent(auth, id, controlResponse(action, decision === "allow"));
    this.deps.log("permission_answered", { session: id.slice(0, 12), allow: decision === "allow" });
    void this.follower.follow(id);
    this.deps.changed(id);
  }

  /**
   * Archive `id` on Anthropic's side with its owner's token. A session already
   * archived there counts as done: a refusal is checked against the session's
   * own status.
   */
  async archive(id: string): Promise<void> {
    const auth = await this.ownerAuth(id);
    try {
      await this.deps.api.archiveSession(auth, id);
    } catch (error) {
      if (!(error instanceof CloudApiError)) throw error;
      if (!(await this.archivedThere(auth, id))) throw error;
    }
  }

  private async archivedThere(auth: CloudAuth, id: string): Promise<boolean> {
    try {
      return (await this.deps.api.fetchSession(auth, id)).status === "archived";
    } catch (error) {
      // The check itself failed: the archive's own error is the one to show.
      if (error instanceof CloudApiError) return false;
      throw error;
    }
  }

  private startDeps(): StartDeps {
    return {
      accounts: this.deps.accounts,
      api: this.deps.api,
      readClaudeSettings: this.deps.readClaudeSettings,
      created: (row, credential, prompt) => {
        this.owners.set(row.id, credential.id);
        if (prompt !== "") this.deps.transcripts.notePosted(row.id, prompt);
      },
      log: this.deps.log,
    };
  }

  /** Start a session as `choice` says (the tool names an account; the dialog does not). */
  async startAs(choice: Omit<CloudChoice, "model"> & { model?: string }): Promise<StartedSession> {
    const started = await startCloudSession(this.startDeps(), {
      ...choice,
      model: choice.model ?? this.deps.model(),
    });
    if (choice.prompt !== "") void this.follower.follow(started.id, { promptsBefore: 0 });
    this.deps.changed();
    return started;
  }

  /** The New session dialog's start: repository and branch; the account is the selected one. */
  async start(start: ExternalSessionStart): Promise<{ id: string }> {
    const started = await this.startAs({
      account: null,
      prompt: start.prompt,
      repo: start.repo,
      branch: start.branch,
      title: null,
      environment: "",
    });
    return { id: started.id };
  }

  /** The `SessionSource` prifly is handed. */
  source(): SessionSource {
    return {
      list: () => this.list(),
      transcript: (id) => this.transcript(id),
      prompt: (id, text) => this.prompt(id, text),
      answerPermission: (id, requestId, decision) => this.answerPermission(id, requestId, decision),
      archive: (id) => this.archive(id),
      start: (start) => this.start(start),
    };
  }
}
