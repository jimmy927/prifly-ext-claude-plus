/**
 * Temp config folders holding a login, and a fake Anthropic: a `fetch` that
 * answers the token endpoint and the usage endpoint and records every call.
 * No test here touches a real `~/.claude` or the network.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "../anthropic";
import { credentialIO } from "../credentials";
import type { UsageDeps } from "../usage";

const made: string[] = [];

/** Remove every folder `folder` made; call from `afterEach`. */
export function cleanFolders(): void {
  for (const dir of made.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.lock`, { recursive: true, force: true });
  }
}

/** Real time: a lock's age is measured against its real mtime. */
export const NOW = Date.now();

/** A config folder whose CLI login is as given, beside an MCP login that must survive a write. */
export function folder(oauth: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-plus-"));
  made.push(dir);
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      mcpOAuth: { kept: true },
      claudeAiOauth: {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: NOW + 3_600_000,
        refreshTokenExpiresAt: NOW + 1,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
        ...oauth,
      },
    }),
  );
  return dir;
}

export async function storedOauth(dir: string): Promise<Record<string, unknown>> {
  const file = (await Bun.file(join(dir, ".credentials.json")).json()) as {
    claudeAiOauth: Record<string, unknown>;
  };
  return file.claudeAiOauth;
}

export type Call = { url: string; method: string; headers: Headers; body: unknown };

/** Shaped like `/api/oauth/usage?cedar_ember=1` (values made up). */
export const USAGE_BODY = {
  limits: [
    { kind: "session", percent: 12, resets_at: "2026-10-22T16:00:00+00:00" },
    { kind: "weekly_all", percent: 40, resets_at: "2026-10-25T16:00:00+00:00" },
    {
      kind: "weekly_scoped",
      percent: 7,
      resets_at: null,
      scope: { model: { display_name: "Fable" } },
    },
    { kind: "something_new", percent: 99 },
  ],
  cedar_ember: {
    eligible: true,
    grants: [{ resets_left: 1, usable_now: true, ends_at: "2026-10-22T16:00:00+00:00" }],
  },
};

export type FakeAnthropic = {
  fetch: Fetch;
  calls: Call[];
  /** The access token the usage endpoint accepts; any other is answered 401. */
  good: string;
  /** What the usage endpoint answers when the token is good. */
  usage: () => Response;
  /** What the token endpoint answers. */
  token: () => Response;
};

export function fakeAnthropic(good = "new-access"): FakeAnthropic {
  const fake: FakeAnthropic = {
    calls: [],
    good,
    usage: () => Response.json(USAGE_BODY),
    token: () =>
      Response.json({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 28_800,
        refresh_token_expires_in: 2_592_000,
        scope: "user:inference user:profile",
      }),
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      fake.calls.push({ url, method: init?.method ?? "GET", headers, body });
      if (url.endsWith("/v1/oauth/token")) return fake.token();
      return headers.get("Authorization") === `Bearer ${fake.good}`
        ? fake.usage()
        : new Response("", { status: 401 });
    },
  };
  return fake;
}

export const CLI_AGENT = "claude-cli/2.1.287 (external, cli)";

export function usageDeps(fake: FakeAnthropic): UsageDeps {
  return { fetch: fake.fetch, io: credentialIO("linux"), userAgent: async () => CLI_AGENT };
}
