/**
 * The `cloud_start` MCP tool (`mcp__prifly__cloud_start`): a cloud session
 * started by another session, as prifly's `start_session` did with its
 * `cloud` option ({account, repo, branch, environment?} beside `prompt`,
 * `name`, `model`). Prifly's own tool is gone with the cloud code, so the
 * options of `cloud` are this tool's arguments, flat. Same wording, same
 * refusals, same answer.
 *
 * The old tool also linked the new session under its caller in the sidebar
 * and refused `notifyParent`; a session source has no parent link, so the
 * session shows beside the others and never wakes its starter.
 */

import type { ExtensionTool } from "@prifly/extension-api";
import type { CloudSessions } from "./source";

export const CLOUD_START = "cloud_start";

const DESCRIPTION = [
  "Start a cloud session: Anthropic's sandbox clones the GitHub repository `repo` (owner/name) at `branch`, which must be pushed to origin and level with it, and runs as the Claude account `account` (its email, which must have a cloud login connected in the Claude plus extension).",
  "`environment` is one of that account's cloud environments, by id or name; default: its usual one.",
  "It is a real cloud session on that account's plan: it spends that account's usage limits, so start one only when you mean to.",
  "`prompt` goes as written and `name` is its title. Returns its id, name and claude.ai URL; it appears in prifly's sidebar and never wakes you.",
].join(" ");

/** A required, non-empty string argument. */
function required(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`refused: ${key} is required`);
  }
  return value.trim();
}

/** An optional string argument; null when absent or blank. */
function optional(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (value === undefined) return null;
  if (typeof value !== "string") throw new Error(`refused: ${key} must be a string`);
  return value.trim() === "" ? null : value.trim();
}

export function cloudStartTool(sessions: CloudSessions, enabled: () => boolean): ExtensionTool {
  return {
    name: CLOUD_START,
    description: DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "Email of the Claude account to run as; it needs a cloud login.",
        },
        repo: {
          type: "string",
          description: "The GitHub repository to clone, owner/name (or its github.com URL).",
        },
        branch: {
          type: "string",
          description:
            "A branch pushed to origin and level with it; cloud clones only what is on GitHub.",
        },
        environment: {
          type: "string",
          description:
            "One of the account's cloud environments, by id or name. Default: its usual one.",
        },
        prompt: {
          type: "string",
          description:
            "The session's first message: a complete brief, since it knows nothing of this conversation.",
        },
        name: {
          type: "string",
          description: "The session's title. Default: from the prompt.",
        },
        model: {
          type: "string",
          description:
            "A Claude model id, or `default`. Default: the extension's cloud model setting.",
        },
      },
      required: ["account", "repo", "branch", "prompt"],
      additionalProperties: false,
    },
    async call(args) {
      if (!enabled())
        throw new Error("refused: cloud sessions are turned off in Claude plus' settings");
      const account = required(args, "account");
      const model = optional(args, "model");
      const started = await sessions.startAs({
        account,
        repo: required(args, "repo"),
        branch: required(args, "branch"),
        prompt: required(args, "prompt"),
        title: optional(args, "name"),
        environment: optional(args, "environment") ?? "",
        ...(model === null ? {} : { model }),
      });
      const answer = { sessionId: started.id, name: started.title, account, url: started.url };
      return `Started a cloud session. ${JSON.stringify(answer)} It runs in Anthropic's cloud as ${account}; the user follows it in prifly or at its URL, and it never wakes you.`;
    },
  };
}
