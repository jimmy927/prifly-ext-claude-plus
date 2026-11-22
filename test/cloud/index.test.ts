import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionModule } from "@prifly/extension-api";
import { CloudAccounts } from "../../cloud/accounts";
import { ACCOUNTS_LAUNCHER } from "../../cloud/launcher";
import { readTokens } from "../../cloud/oauth";
import * as extension from "../../index";
import { fakeAnthropic, fakeCloudApi, tokenReply } from "./fakes";

// The module is what prifly imports: it must fit the contract as a whole, launcher included.
const module: ExtensionModule = extension;

let stop: (() => void) | undefined;
// `activate` wires the real fetch: a test here that reached it would reach Anthropic.
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (() => {
    throw new Error("a test made a real network call");
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  stop?.();
});

const NOW = Date.parse("2026-11-22T12:00:00Z");

async function addAccount(fake: ReturnType<typeof fakeCloudApi>, email: string, tag: string) {
  const accounts = new CloudAccounts(fake.secrets, {
    fetch: fakeAnthropic(() => undefined).fetch,
    now: () => NOW,
  });
  return accounts.saveTokens(readTokens(JSON.stringify(tokenReply(email, tag)), NOW), null);
}

test("activate registers the source and the tool, and says cloud sessions are on", async () => {
  const fake = fakeCloudApi();
  stop = (await module.activate(fake.api)) ?? undefined;
  expect(fake.source()).not.toBeNull();
  expect(fake.tools.map((tool) => tool.name)).toEqual(["cloud_start"]);
  expect(fake.statuses.at(-1)).toContain("Cloud sessions are on");
  // Nothing connected, so nothing is asked of Anthropic and nothing listed.
  expect(await fake.source()?.list()).toEqual([]);
});

test("activate with the cloud setting off registers nothing and says so", async () => {
  const fake = fakeCloudApi();
  fake.settings["cloudSessions"] = false;
  stop = (await module.activate(fake.api)) ?? undefined;
  expect(fake.source()).toBeNull();
  expect(fake.tools).toEqual([]);
  expect(fake.statuses.at(-1)).toContain("Cloud sessions are off");
});

test("activate without session-source says what is missing and starts nothing", async () => {
  const fake = fakeCloudApi({ features: ["settings", "status", "secrets"] });
  delete (fake.api as { sessionSource?: unknown }).sessionSource;
  stop = (await module.activate(fake.api)) ?? undefined;
  expect(fake.source()).toBeNull();
  expect(fake.tools).toEqual([]);
  expect(fake.statuses.at(-1)).toContain('"session-source"');
});

test("changing the cloud setting while running asks for a reload instead of half applying it", async () => {
  const fake = fakeCloudApi();
  stop = (await module.activate(fake.api)) ?? undefined;
  fake.settings["cloudSessions"] = false;
  fake.settingsChanged();
  expect(fake.statuses.at(-1)).toContain("Reload Claude plus");
});

test("the launcher lists the accounts with their menu, and removes one", async () => {
  const fake = fakeCloudApi();
  stop = (await module.activate(fake.api)) ?? undefined;
  const a = await addAccount(fake, "a@example.com", "a");
  await addAccount(fake, "b@example.com", "b");
  const rows = await module.choices?.(ACCOUNTS_LAUNCHER, "");
  const list = Array.isArray(rows) ? rows : [];
  expect(list.map((row) => row.key)).toEqual([
    `account:${a.id}`,
    expect.stringMatching(/^account:/),
    "add",
    "add-paste",
  ]);
  expect(list[0]).toMatchObject({ title: "a@example.com", tone: "good" });
  expect(list[0]?.actions?.map((action) => action.id)).toEqual(["select", "remove"]);
  // The add rows say the risk.
  expect(list.at(-1)?.detail).toContain("ban risk");

  const message = await module.action?.(`account:${a.id}`, "remove");
  expect(message).toContain("Removed a@example.com");
  expect(
    await new CloudAccounts(fake.secrets, {
      fetch: fakeAnthropic(() => undefined).fetch,
      now: () => NOW,
    }).get(a.id),
  ).toBeNull();
  // Prifly is told the sessions moved, so the removed account's rows go.
  expect(fake.changed).toContain(undefined);
  expect(await module.action?.(`account:${a.id}`, "remove")).toContain("already gone");
});

test("picking an account row selects nothing and removes nothing; its menu selects", async () => {
  const fake = fakeCloudApi();
  stop = (await module.activate(fake.api)) ?? undefined;
  await addAccount(fake, "a@example.com", "a");
  const b = await addAccount(fake, "b@example.com", "b");
  const picked = await module.launch?.(ACCOUNTS_LAUNCHER, `account:${b.id}`, "", { again: false });
  expect(picked).toMatchObject({ prompt: "" });
  expect(picked?.message).toContain("menu");
  expect(await module.action?.(`account:${b.id}`, "select")).toContain("b@example.com");
  expect(fake.secrets.store.get("cloud.selected")).toBe(b.id);
});

test("with cloud sessions off the launcher says why instead of offering to add an account", async () => {
  const fake = fakeCloudApi();
  fake.settings["cloudSessions"] = false;
  stop = (await module.activate(fake.api)) ?? undefined;
  const rows = await module.choices?.(ACCOUNTS_LAUNCHER, "");
  expect(rows).toEqual([
    expect.objectContaining({ key: "off", title: "Cloud sessions are not running" }),
  ]);
  const picked = await module.launch?.(ACCOUNTS_LAUNCHER, "add", "", { again: false });
  expect(picked).toEqual({ prompt: "", message: expect.stringContaining("off") });
});
