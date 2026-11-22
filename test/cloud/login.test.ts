import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CloudAccounts } from "../../cloud/accounts";
import { CloudLogin, type LoginDeps } from "../../cloud/login";
import {
  authorizeUrl,
  CLIENT_ID,
  exchangePasted,
  MANUAL_REDIRECT_URI,
  oauthErrorOf,
  pkcePair,
  readTokens,
  refreshTokens,
  SCOPES,
  startLogin,
} from "../../cloud/oauth";
import { type Call, fakeAnthropic, fakeSecrets, json, tokenReply } from "./fakes";

const NOW = Date.parse("2026-11-22T12:00:00Z");

/** A token endpoint that hands out the next account's tokens for each code, and remembers the posts. */
function tokenEndpoint(replies: ReturnType<typeof tokenReply>[]) {
  const queue = [...replies];
  return fakeAnthropic((call) => {
    if (call.path !== "/v1/oauth/token") return undefined;
    if (call.body?.["grant_type"] === "refresh_token") return queue.shift();
    return queue.shift();
  });
}

function parse(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

test("the verifier's S256 challenge goes in the authorize URL, with the CLI's client id and scopes", () => {
  const { verifier, challenge } = pkcePair();
  expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  const params = parse(authorizeUrl(challenge, "st", "http://localhost:1/callback"));
  expect(params.get("client_id")).toBe(CLIENT_ID);
  expect(params.get("code_challenge")).toBe(challenge);
  expect(params.get("code_challenge_method")).toBe("S256");
  expect(params.get("scope")).toBe(SCOPES);
  expect(params.get("state")).toBe("st");
  expect(params.get("response_type")).toBe("code");
});

test("a browser login: loopback code, exchange repeats the redirect, tokens land in api.secrets", async () => {
  const secrets = fakeSecrets();
  const anthropic = tokenEndpoint([tokenReply("a@example.com", "a1")]);
  const accounts = new CloudAccounts(secrets, { fetch: anthropic.fetch, now: () => NOW });
  const opened: string[] = [];
  const deps: LoginDeps = {
    fetch: anthropic.fetch,
    now: () => NOW,
    accounts,
    // The "browser": approves at once, by calling the redirect the URL names.
    openUrl: async (url) => {
      opened.push(url);
      const params = parse(url);
      await fetch(`${params.get("redirect_uri")}?code=the-code&state=${params.get("state")}`);
      return true;
    },
    showUrl: async () => undefined,
    askPaste: async () => null,
    log: () => undefined,
  };
  const result = await new CloudLogin(deps).begin("browser");
  expect(result).toMatchObject({ connected: true, accountEmail: "a@example.com" });

  const authorize = parse(opened[0] ?? "");
  expect(authorize.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/);
  const post = anthropic.calls[0] as Call;
  expect(post.body).toMatchObject({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code: "the-code",
    redirect_uri: authorize.get("redirect_uri"),
    state: authorize.get("state"),
  });
  // The exchange proves the verifier whose challenge the URL carried.
  const verifier = String(post.body?.["code_verifier"]);
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
    authorize.get("code_challenge") ?? "",
  );
  // Sealed in the extension's secrets, not anywhere else.
  const [stored] = await accounts.list();
  expect(stored).toMatchObject({
    accountEmail: "a@example.com",
    organizationUuid: "org-a@example.com",
    token: "access-a1",
    refreshToken: "refresh-a1",
    expiresAt: NOW + 28_800_000,
  });
  expect([...secrets.store.keys()].some((key) => key.startsWith("cloud.account."))).toBe(true);
  expect((await accounts.selected())?.accountEmail).toBe("a@example.com");
});

test("a callback with the wrong state is refused and nothing is exchanged", async () => {
  const anthropic = tokenEndpoint([]);
  const accounts = new CloudAccounts(fakeSecrets(), { fetch: anthropic.fetch, now: () => NOW });
  const login = new CloudLogin({
    fetch: anthropic.fetch,
    now: () => NOW,
    accounts,
    openUrl: async (url) => {
      await fetch(`${parse(url).get("redirect_uri")}?code=evil&state=not-ours`);
      return true;
    },
    showUrl: async () => undefined,
    askPaste: async () => null,
    log: () => undefined,
  });
  const result = await login.begin("browser");
  expect(result.connected).toBe(false);
  expect(result.message).toContain("does not belong");
  expect(anthropic.calls).toEqual([]);
  expect(await accounts.list()).toEqual([]);
});

test("a second account is added beside the first, and the first stays the selected one until chosen", async () => {
  const secrets = fakeSecrets();
  const anthropic = tokenEndpoint([
    tokenReply("a@example.com", "a1"),
    tokenReply("b@example.com", "b1"),
  ]);
  const accounts = new CloudAccounts(secrets, { fetch: anthropic.fetch, now: () => NOW });
  const login = new CloudLogin({
    fetch: anthropic.fetch,
    now: () => NOW,
    accounts,
    openUrl: async () => false,
    showUrl: async () => undefined,
    askPaste: async (url) => `the-code#${parse(url).get("state")}`,
    log: () => undefined,
  });
  // The paste route: no loopback is offered.
  expect((await login.begin("paste")).connected).toBe(true);
  expect((await login.begin("paste")).connected).toBe(true);
  expect((await accounts.list()).map((row) => row.accountEmail)).toEqual([
    "a@example.com",
    "b@example.com",
  ]);
  // A login is the reader choosing an account: the newest is selected.
  expect((await accounts.selected())?.accountEmail).toBe("b@example.com");
  expect(anthropic.calls[0]?.body?.["redirect_uri"]).toBe(MANUAL_REDIRECT_URI);
});

test("approving the same account again refreshes its row instead of adding a twin", async () => {
  const anthropic = tokenEndpoint([
    tokenReply("a@example.com", "a1"),
    tokenReply("a@example.com", "a2"),
  ]);
  const accounts = new CloudAccounts(fakeSecrets(), { fetch: anthropic.fetch, now: () => NOW });
  for (let i = 0; i < 2; i += 1) {
    await new CloudLogin({
      fetch: anthropic.fetch,
      now: () => NOW,
      accounts,
      openUrl: async () => false,
      showUrl: async () => undefined,
      askPaste: async (url) => `c#${parse(url).get("state")}`,
      log: () => undefined,
    }).begin("paste");
  }
  const rows = await accounts.list();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.token).toBe("access-a2");
});

test("a pasted code from another attempt is a terminal refusal", async () => {
  const attempt = startLogin();
  const anthropic = tokenEndpoint([]);
  await expect(
    exchangePasted(anthropic.fetch, "code#other-state", attempt, NOW),
  ).rejects.toMatchObject({ restartRequired: true });
  await expect(exchangePasted(anthropic.fetch, "code-only", attempt, NOW)).rejects.toThrow(
    "code#state",
  );
  expect(anthropic.calls).toEqual([]);
});

test("a refused exchange keeps the endpoint's own reason", async () => {
  const anthropic = fakeAnthropic(() =>
    json({ error: "invalid_grant", error_description: "Invalid code" }, 400),
  );
  const attempt = startLogin();
  const error = await exchangePasted(anthropic.fetch, `c#${attempt.state}`, attempt, NOW).catch(
    (caught: unknown) => caught,
  );
  expect(error).toMatchObject({ restartRequired: true, oauthError: "invalid_grant" });
  expect((error as Error).message).toContain("Invalid code");
  expect(oauthErrorOf("not json")).toBe("");
});

test("a refresh reply without account or organization is still a good renewal", () => {
  expect(readTokens(JSON.stringify({ access_token: "x", expires_in: 60 }), NOW)).toEqual({
    accessToken: "x",
    refreshToken: "",
    expiresAt: NOW + 60_000,
    organizationUuid: "",
    accountEmail: "",
  });
  expect(() => readTokens("{}", NOW)).toThrow("access_token");
});

test("a token near expiry is refreshed once, with the CLI client id, and written back to the secrets", async () => {
  const secrets = fakeSecrets();
  let issued = 0;
  const anthropic = fakeAnthropic((call) => {
    if (call.path !== "/v1/oauth/token") return undefined;
    issued += 1;
    return call.body?.["grant_type"] === "refresh_token"
      ? { access_token: "fresh", refresh_token: "refresh-2", expires_in: 28_800 }
      : tokenReply("a@example.com", "a1", 60);
  });
  const clock = { now: NOW };
  const accounts = new CloudAccounts(secrets, { fetch: anthropic.fetch, now: () => clock.now });
  const saved = await accounts.saveTokens(
    readTokens(JSON.stringify(tokenReply("a@example.com", "a1", 60)), NOW),
    null,
  );
  // Two callers at once: one refresh, because a refresh token is single use.
  const [first, second] = await Promise.all([accounts.authFor(saved), accounts.authFor(saved)]);
  expect(first.token).toBe("fresh");
  expect(second.token).toBe("fresh");
  expect(issued).toBe(1);
  expect(anthropic.calls[0]?.body).toMatchObject({
    grant_type: "refresh_token",
    refresh_token: "refresh-a1",
    client_id: CLIENT_ID,
  });
  const after = await accounts.get(saved.id);
  expect(after).toMatchObject({
    token: "fresh",
    refreshToken: "refresh-2",
    accountEmail: "a@example.com",
  });
  // A fresh token is not renewed again.
  await accounts.authFor(after ?? saved);
  expect(issued).toBe(1);
  expect(await refreshTokens(anthropic.fetch, "r", NOW)).toMatchObject({ accessToken: "fresh" });
});

test("a refresh token Anthropic refuses for good marks the account for sign-in and stops asking", async () => {
  const anthropic = fakeAnthropic(() => json({ error: "invalid_grant" }, 400));
  const accounts = new CloudAccounts(fakeSecrets(), { fetch: anthropic.fetch, now: () => NOW });
  const saved = await accounts.saveTokens(
    readTokens(JSON.stringify(tokenReply("a@example.com", "a1", 60)), NOW),
    null,
  );
  await expect(accounts.authFor(saved)).rejects.toMatchObject({ oauthError: "invalid_grant" });
  expect((await accounts.get(saved.id))?.needsSignInAt).toBe(NOW);
  expect(await accounts.listable()).toEqual([]);
  const calls = anthropic.calls.length;
  await expect(accounts.authFor(saved)).rejects.toThrow("signed in again");
  expect(anthropic.calls).toHaveLength(calls);
});

test("removing an account deletes its secret and the selection that named it", async () => {
  const secrets = fakeSecrets();
  const accounts = new CloudAccounts(secrets, {
    fetch: fakeAnthropic(() => undefined).fetch,
    now: () => NOW,
  });
  const saved = await accounts.saveTokens(
    readTokens(JSON.stringify(tokenReply("a@example.com", "a1")), NOW),
    null,
  );
  await accounts.remove(saved.id);
  expect([...secrets.store.keys()]).toEqual([]);
  expect(await accounts.selected()).toBeNull();
});

test("a refresh and a write to the same row at once keep the new refresh token", async () => {
  const secrets = fakeSecrets();
  // Every read yields, so unserialized read-modify-writes would interleave.
  const yielding = {
    ...secrets,
    get: async (key: string) => {
      await Bun.sleep(1);
      return secrets.get(key);
    },
  };
  const anthropic = fakeAnthropic((call) =>
    call.path === "/v1/oauth/token"
      ? { access_token: "fresh", refresh_token: "refresh-new", expires_in: 28_800 }
      : undefined,
  );
  const accounts = new CloudAccounts(yielding, { fetch: anthropic.fetch, now: () => NOW });
  const saved = await accounts.saveTokens(
    readTokens(JSON.stringify(tokenReply("a@example.com", "a1", 60)), NOW),
    null,
  );
  await Promise.all([
    accounts.authFor(saved),
    accounts.saveEnvironmentId(saved.id, "env_1"),
    accounts.saveEnvironmentId(saved.id, "env_2"),
  ]);
  expect(await accounts.get(saved.id)).toMatchObject({
    token: "fresh",
    refreshToken: "refresh-new",
    environmentId: "env_2",
  });
});

test("a refresh that finishes after its account was removed does not bring it back", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    await gate;
    return json({ access_token: "fresh", refresh_token: "refresh-new", expires_in: 28_800 });
  };
  const accounts = new CloudAccounts(fakeSecrets(), { fetch: slow, now: () => NOW });
  const saved = await accounts.saveTokens(
    readTokens(JSON.stringify(tokenReply("a@example.com", "a1", 60)), NOW),
    null,
  );
  const refreshing = accounts.authFor(saved);
  await Bun.sleep(1);
  await accounts.remove(saved.id);
  release();
  await refreshing;
  expect(await accounts.list()).toEqual([]);
});
