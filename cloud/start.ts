/**
 * Starting a cloud session: the account, the GitHub repository and branch,
 * the environment. Both callers (the New session dialog through
 * `SessionSource.start`, and the `cloud_start` tool) go through here, so the
 * same account resolution, repository check, environment choice and owner
 * recording apply to both.
 *
 * The sandbox clones from GitHub on Anthropic's side, so it sees only what is
 * pushed. Prifly's own port checked the checkout's branch against origin; a
 * session source is given only a repository label and a branch, so that
 * check is not possible here: an unpushed branch makes a session that fails
 * to clone, which shows on its row (`state.ts`).
 */

import type { CloudAccounts, CloudAuth, CloudCredential } from "./accounts";
import { chooseEnvironment, configuredEnvironmentId, type EnvironmentChoice } from "./environments";
import { ClaudeLoginError } from "./oauth";
import { CloudApiError, type SessionRow } from "./rows";
import type { SessionApi } from "./session-api";
import { sessionUrl } from "./state";

/** What a start is asked for. */
export type CloudChoice = {
  /** The account's email; null takes the selected one. */
  account: string | null;
  prompt: string;
  /** `owner/name`, a github.com URL or an ssh remote. */
  repo: string;
  /** "" takes the repository's default branch. */
  branch: string;
  /** The session's title; null makes it from the prompt, or the repository when there is none. */
  title: string | null;
  /** A Claude model id, or "default". */
  model: string;
  /** An environment of the account by id or name; "" takes its usual one. */
  environment: string;
};

export type StartDeps = {
  accounts: CloudAccounts;
  api: SessionApi;
  /** The text of `~/.claude/settings.json`, or null when there is none. */
  readClaudeSettings: () => Promise<string | null>;
  /** Record who owns the new session, and that its prompt went out (`transcript.ts`). */
  created: (row: SessionRow, credential: CloudCredential, prompt: string) => void;
  log: (event: string, fields?: Record<string, string | number | boolean | null>) => void;
};

/** What a start answers. */
export type StartedSession = { id: string; title: string; account: string; url: string };

/** The `owner/name` slug of a GitHub repository given as one, a github.com URL or an ssh remote. */
export function repoSlug(repo: string): string | null {
  const text = repo.trim();
  const plain = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (plain !== null) return `${plain[1]}/${(plain[2] ?? "").replace(/\.git$/, "")}`;
  const url =
    /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      text,
    );
  return url === null ? null : `${url[1]}/${url[2]}`;
}

/** The credential a start runs as: the account named by its email, else the selected one. */
async function credentialFor(
  accounts: CloudAccounts,
  email: string | null,
): Promise<CloudCredential> {
  if (email !== null) {
    const found = await accounts.byEmail(email);
    if (found !== null) return found;
    const known = (await accounts.list()).map((row) => row.accountEmail).filter(Boolean);
    throw new ClaudeLoginError(
      `no cloud login for ${email}; connected: ${known.join(", ") || "none"}`,
    );
  }
  const selected = await accounts.selected();
  if (selected === null) {
    throw new ClaudeLoginError(
      "no Claude account is connected for cloud sessions: add one first",
      true,
    );
  }
  return selected;
}

/**
 * The environment this account's session gets a worker in: the one named (by
 * id or name; one that is not there is refused, since a caller that named it
 * did not mean another), else the `/remote-env` pick, else the
 * Anthropic-hosted one, else the first that is not a bridge. The answer is
 * stored on the credential, but not trusted on its own: every start re-reads
 * the list (one GET, next to a session creation).
 */
async function environmentFor(
  deps: StartDeps,
  auth: CloudAuth,
  requested: string,
): Promise<EnvironmentChoice> {
  const environments = await deps.api.listEnvironments(auth);
  const wanted = requested.trim();
  if (wanted !== "") {
    const lower = wanted.toLowerCase();
    const found =
      environments.find((row) => row.id === wanted) ??
      environments.find((row) => row.name.toLowerCase() === lower);
    if (found !== undefined) return found;
    const names = environments.map((row) => `${row.name} (${row.id})`).join(", ");
    throw new CloudApiError(
      0,
      `${auth.credential.accountEmail} has no cloud environment "${wanted}"; it has: ${names || "none"}`,
    );
  }
  const chosen = chooseEnvironment(
    environments,
    configuredEnvironmentId(await deps.readClaudeSettings()),
  );
  if (chosen === null) {
    throw new CloudApiError(
      0,
      `the Claude account ${auth.credential.accountEmail} has no cloud environment: ` +
        "open claude.ai/code once as that account, which is what creates one",
    );
  }
  return chosen;
}

/**
 * Create the session as the choice says and give it its opening prompt. The
 * prompt is a second call: creation only provisions the sandbox. If it fails
 * the session exists and will never do anything, so the failure names the
 * session rather than pretending nothing happened.
 */
export async function startCloudSession(
  deps: StartDeps,
  choice: CloudChoice,
): Promise<StartedSession> {
  const slug = repoSlug(choice.repo);
  if (slug === null) {
    throw new Error(
      `${choice.repo} is not a GitHub repository. Cloud sessions can only clone from GitHub; give it as owner/name.`,
    );
  }
  const credential = await credentialFor(deps.accounts, choice.account);
  const auth = await deps.accounts.authFor(credential);
  // The GitHub connection, before a session is spent on an account without one.
  const access = await deps.api.repoInfo(auth, slug);
  if (access.error !== "") throw new CloudApiError(0, access.error);
  const environment = await environmentFor(deps, auth, choice.environment);
  if (environment.id !== credential.environmentId) {
    await deps.accounts.saveEnvironmentId(credential.id, environment.id);
    deps.log("cloud_environment", {
      id: environment.id,
      name: environment.name,
      kind: environment.kind,
    });
  }
  const row = await deps.api.createSession(auth, {
    title: (choice.title ?? (choice.prompt === "" ? slug : choice.prompt.slice(0, 60))).slice(
      0,
      120,
    ),
    environment_id: environment.id,
    config: {
      model: choice.model === "" ? "default" : choice.model,
      sources: [
        {
          type: "git_repository",
          url: `https://github.com/${slug}`,
          revision: choice.branch.trim() || access.defaultBranch || "main",
          sparse_checkout_paths: [],
        },
      ],
    },
  });
  deps.created(row, credential, choice.prompt);
  deps.log("cloud_started", { id: row.id });
  if (choice.prompt !== "") await deps.api.sendUserMessage(auth, row.id, choice.prompt);
  return {
    id: row.id,
    title: row.title,
    account: credential.accountEmail,
    url: sessionUrl(row.id),
  };
}
