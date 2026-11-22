import { afterEach, expect, test } from "bun:test";
import { CLOUD_START } from "../../cloud/tool";
import { event, json } from "./fakes";
import { type World, world } from "./world";

let current: World | undefined;
afterEach(() => current?.handle.stop());

/** Two connected accounts, a (selected first) and b, as two logins would have left them. */
async function twoAccounts() {
  const w = world();
  current = w;
  const a = await w.connect("a@example.com", "a");
  const b = await w.connect("b@example.com", "b");
  return { w, a, b };
}

const RECENT = "2026-11-22T11:59:00Z";

test("list returns every account's sessions, each naming its own account", async () => {
  const { w, a, b } = await twoAccounts();
  w.add(a, "cse_a1", { status_bucket: "working", last_event_at: RECENT, title: "fix the bug" });
  w.add(b, "cse_b1", {
    status_bucket: "blocked",
    external_metadata: {
      last_served_model: "",
      pending_action: {
        request_id: "req-1",
        tool_use_id: "tu-1",
        tool_name: "Bash",
        input: { command: "ls" },
      },
    },
  });
  const listed = await w.source().list();
  expect(listed.map((each) => [each.id, each.account]).sort()).toEqual([
    ["cse_a1", "a@example.com"],
    ["cse_b1", "b@example.com"],
  ]);
  const first = listed.find((each) => each.id === "cse_a1");
  expect(first).toMatchObject({
    title: "fix the bug",
    cwd: "acme/app@main",
    state: "working",
    model: "claude-opus-5-1",
    url: "https://claude.ai/code/session_a1",
  });
  // b's session waits on a tool call, which prifly shows as a permission card.
  expect(listed.find((each) => each.id === "cse_b1")).toMatchObject({
    state: "waiting",
    model: "claude-opus-5",
    permission: {
      requestId: "req-1",
      toolName: "Bash",
      input: JSON.stringify({ command: "ls" }, null, 2),
    },
  });
  // Each account asked for its own list, with its own token.
  const lists = w.anthropic.calls.filter((call) => call.path === "/v1/code/sessions");
  expect(lists.map((call) => call.token).sort()).toEqual(["access-a", "access-b"]);
});

test("an account that cannot be read leaves the other's sessions standing", async () => {
  const w = world({
    wrap: (real) => async (url, init) =>
      new Headers(init?.headers).get("Authorization") === "Bearer access-b"
        ? json({ error: "revoked" }, 401)
        : real(url, init),
  });
  current = w;
  const a = await w.connect("a@example.com", "a");
  const b = await w.connect("b@example.com", "b");
  w.add(a, "cse_a1", { status_bucket: "working", last_event_at: RECENT });
  w.add(b, "cse_b1", { status_bucket: "working", last_event_at: RECENT });
  expect((await w.source().list()).map((each) => each.id)).toEqual(["cse_a1"]);
  expect(w.fake.logs).toContain("cloud_list_failed");
});

test("the first listing of an account keeps its finished sessions out; later listings hide nothing", async () => {
  const { w, a } = await twoAccounts();
  w.add(a, "cse_done", { status_bucket: "completed" });
  w.add(a, "cse_busy", { status_bucket: "working", last_event_at: RECENT });
  expect((await w.source().list()).map((each) => each.id)).toEqual(["cse_busy"]);
  // A session that turns finished later stays where it is; so does a new finished one.
  const busy = w.rows.get("cse_busy");
  if (busy !== undefined) busy.row.status_bucket = "completed";
  w.add(a, "cse_done2", { status_bucket: "completed" });
  expect((await w.source().list()).map((each) => each.id).sort()).toEqual([
    "cse_busy",
    "cse_done2",
  ]);
});

test("a prompt goes out with the owner's token, as the reader's turn", async () => {
  const { w, b } = await twoAccounts();
  w.add(b, "cse_b1", { status_bucket: "working", last_event_at: RECENT });
  await w.source().list();
  await w.source().prompt("cse_b1", "also run the tests");
  expect(w.posted).toHaveLength(1);
  expect(w.posted[0]).toMatchObject({
    id: "cse_b1",
    token: "access-b",
    payload: { type: "user", message: { role: "user", content: "also run the tests" } },
  });
  expect(w.fake.changed).toContain("cse_b1");
});

test("a permission answer re-reads the request, goes to the owner, and a stale request id is not sent", async () => {
  const { w, b } = await twoAccounts();
  const action = {
    request_id: "req-1",
    tool_use_id: "tu-1",
    tool_name: "Bash",
    input: { command: "rm x" },
  };
  w.add(b, "cse_b1", {
    status_bucket: "blocked",
    external_metadata: { last_served_model: "", pending_action: action },
  });
  await w.source().list();
  await w.source().answerPermission("cse_b1", "req-1", "allow");
  expect(w.posted[0]).toMatchObject({
    token: "access-b",
    payload: {
      type: "control_response",
      response: {
        request_id: "req-1",
        subtype: "success",
        response: { behavior: "allow", toolUseID: "tu-1", updatedInput: { command: "rm x" } },
      },
    },
  });
  await w.source().answerPermission("cse_b1", "req-1", "deny");
  expect(w.posted[1]?.payload).toMatchObject({
    response: { response: { behavior: "deny", toolUseID: "tu-1" } },
  });
  // Somebody answered from claude.ai meanwhile: the id no longer matches, nothing is sent.
  await w.source().answerPermission("cse_b1", "req-0", "allow");
  expect(w.posted).toHaveLength(2);
});

test("archive goes to the owner; a refusal for a session already archived there counts as done", async () => {
  const { w, a, b } = await twoAccounts();
  w.add(a, "cse_a1", { status_bucket: "working", last_event_at: RECENT });
  w.add(b, "cse_b1", { status_bucket: "working", last_event_at: RECENT });
  await w.source().list();
  await w.source().archive("cse_b1");
  expect(w.archived).toEqual(["cse_b1"]);
  const archive = w.anthropic.calls.find((call) => call.path.endsWith("/archive"));
  expect(archive?.token).toBe("access-b");

  // The API refuses an archive of an archived session (409); its status says it is done.
  const rowA = w.rows.get("cse_a1");
  if (rowA !== undefined) rowA.row.status = "archived";
  const seen = w.anthropic.calls.length;
  await expect(w.source().archive("cse_a1")).resolves.toBeUndefined();
  expect(w.anthropic.calls.length).toBeGreaterThan(seen);
});

test("a session no listing has seen is found by listing once, and refused when no account owns it", async () => {
  const { w, a } = await twoAccounts();
  w.add(a, "cse_fresh", { status_bucket: "working", last_event_at: RECENT });
  await w.source().prompt("cse_fresh", "hello");
  expect(w.posted[0]?.token).toBe("access-a");
  await expect(w.source().prompt("cse_nobody", "hello")).rejects.toThrow(
    "no connected Claude account owns",
  );
});

test("start asks for the repository's access and default branch, picks the Anthropic-hosted environment, and sends the prompt", async () => {
  const { w } = await twoAccounts();
  w.environments.set("access-a", [
    { id: "env_bridge", name: "my laptop", config: { type: "bridge" } },
    { id: "env_other", name: "custom", config: { type: "byoc" } },
    { id: "env_cloud", name: "Anthropic Cloud", config: { type: "anthropic_cloud" } },
    { id: "env_gone", name: "old", archived_at: "2026-01-01", config: { type: "anthropic_cloud" } },
  ]);
  // The first account connected is the selected one.
  const started = await w
    .source()
    .start?.({ prompt: "add a README", repo: "acme/app", branch: "" });
  expect(started).toEqual({ id: "cse_new1" });
  const create = w.created[0];
  expect(create?.token).toBe("access-a");
  expect(create?.body).toEqual({
    title: "add a README",
    environment_id: "env_cloud",
    config: {
      model: "default",
      sources: [
        {
          type: "git_repository",
          url: "https://github.com/acme/app",
          revision: "trunk",
          sparse_checkout_paths: [],
        },
      ],
    },
  });
  // The opening prompt is a second call, with the owner's token, and the owner is known at once.
  expect(w.posted[0]).toMatchObject({
    id: "cse_new1",
    token: "access-a",
    payload: { type: "user" },
  });
  expect(w.fake.changed).toContain(undefined);
  const stored = await w.handle.accounts.byEmail("a@example.com");
  expect(stored?.environmentId).toBe("env_cloud");
});

test("start honours the /remote-env pick, a branch, a GitHub URL and the cloud model setting", async () => {
  const w = world({
    settings: { cloudModel: "claude-opus-5" },
    readClaudeSettings: async () =>
      JSON.stringify({ remote: { defaultEnvironmentId: "env_mine" } }),
  });
  current = w;
  const token = await w.connect("a@example.com", "a");
  w.environments.set(token, [
    { id: "env_cloud", name: "Anthropic Cloud", config: { type: "anthropic_cloud" } },
    { id: "env_mine", name: "Mine", config: { type: "byoc" } },
  ]);
  await w
    .source()
    .start?.({ prompt: "x", repo: "https://github.com/acme/app.git", branch: "feature" });
  const body = w.created[0]?.body as {
    environment_id: string;
    config: { model: string; sources: { url: string; revision: string }[] };
  };
  expect(body.environment_id).toBe("env_mine");
  expect(body.config.model).toBe("claude-opus-5");
  expect(body.config.sources[0]).toMatchObject({
    url: "https://github.com/acme/app",
    revision: "feature",
  });
});

test("start refuses a repository that is not on GitHub, and an account without a cloud login", async () => {
  const w = world();
  current = w;
  await expect(
    w.source().start?.({ prompt: "x", repo: "gitlab.com/a/b", branch: "" }),
  ).rejects.toThrow("not a GitHub");
  await expect(w.source().start?.({ prompt: "x", repo: "acme/app", branch: "" })).rejects.toThrow(
    "no Claude account is connected",
  );
  expect(w.created).toEqual([]);
});

test("the cloud_start tool is registered with the old tool's arguments and starts as the named account", async () => {
  const { w, b } = await twoAccounts();
  w.environments.set(b, [
    { id: "env_cloud", name: "Anthropic Cloud", config: { type: "anthropic_cloud" } },
    { id: "env_big", name: "Big box", config: { type: "byoc" } },
  ]);
  const [tool] = w.fake.tools;
  expect(tool?.name).toBe(CLOUD_START);
  const schema = tool?.inputSchema as { required: string[]; properties: Record<string, unknown> };
  expect(schema.required).toEqual(["account", "repo", "branch", "prompt"]);
  expect(Object.keys(schema.properties).sort()).toEqual([
    "account",
    "branch",
    "environment",
    "model",
    "name",
    "prompt",
    "repo",
  ]);
  const text = await tool?.call(
    {
      account: "b@example.com",
      repo: "acme/app",
      branch: "main",
      prompt: "do it",
      name: "Job",
      environment: "big box",
    },
    {} as never,
  );
  // Not the selected account (a): the tool names b.
  expect(w.created[0]?.token).toBe("access-b");
  const body = w.created[0]?.body as { environment_id: string; title: string };
  expect(body.environment_id).toBe("env_big");
  expect(body.title).toBe("Job");
  expect(text).toStartWith("Started a cloud session. ");
  expect(text).toContain('"sessionId":"cse_new1"');
  expect(text).toContain('"account":"b@example.com"');
  // Refusals read as the old tool's did.
  await expect(
    tool?.call({ account: "b@example.com", repo: "acme/app", prompt: "x" }, {} as never),
  ).rejects.toThrow("branch is required");
  await expect(
    tool?.call(
      {
        account: "b@example.com",
        repo: "acme/app",
        branch: "main",
        prompt: "x",
        environment: "nope",
      },
      {} as never,
    ),
  ).rejects.toThrow('no cloud environment "nope"');
  await expect(
    tool?.call(
      { account: "nobody@example.com", repo: "acme/app", branch: "main", prompt: "x" },
      {} as never,
    ),
  ).rejects.toThrow("no cloud login for nobody@example.com");
});

test("the setting off registers nothing and makes no call", async () => {
  const w = world();
  current = w;
  const off = (await import("./fakes")).fakeCloudApi();
  off.settings["cloudSessions"] = false;
  const { startCloud } = await import("../../cloud");
  const said: string[] = [];
  const result = startCloud(off.api, w.env, {
    cloud: (text) => said.push(text),
    usage: () => undefined,
  });
  expect("reason" in result).toBe(true);
  expect(off.source()).toBeNull();
  expect(off.tools).toEqual([]);
  expect(said).toEqual(["Cloud sessions are off"]);
  expect(w.anthropic.calls).toEqual([]);
});

test("without the session-source feature, or without secrets, it only says so", async () => {
  const { fakeCloudApi } = await import("./fakes");
  const { startCloud } = await import("../../cloud");
  const w = world();
  current = w;
  for (const options of [{ features: ["settings", "status", "secrets"] }, { withSecrets: false }]) {
    const fake = fakeCloudApi(options);
    if (options.features !== undefined)
      delete (fake.api as { sessionSource?: unknown }).sessionSource;
    const said: string[] = [];
    const result = startCloud(fake.api, w.env, {
      cloud: (text) => said.push(text),
      usage: () => undefined,
    });
    expect("reason" in result).toBe(true);
    expect(said[0]).toStartWith("Cloud sessions need");
    expect(fake.tools).toEqual([]);
  }
  expect(event("e", "user", {}).event_type).toBe("user");
});
