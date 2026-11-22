import { expect, test } from "bun:test";
import { CALLBACK_PATH, readCallback, startLoopback } from "../../cloud/loopback";
import { ClaudeLoginError } from "../../cloud/oauth";

const STATE = "the-state";

function callback(query: string): string {
  return `http://localhost:1${CALLBACK_PATH}?${query}`;
}

test("a callback with this attempt's state hands over its code", () => {
  expect(readCallback(callback("code=abc123&state=the-state"), STATE)).toEqual({
    ok: true,
    code: "abc123",
  });
});

// The port is reachable by anything on this machine, so without this check a
// local process could have a code of its own choosing exchanged.
test("a callback carrying another login's state, or no code, is refused", () => {
  expect(readCallback(callback("code=abc123&state=someone-elses"), STATE)).toEqual({
    ok: false,
    message: expect.stringContaining("does not belong"),
  });
  expect(readCallback(callback("state=the-state"), STATE)).toEqual({
    ok: false,
    message: expect.stringContaining("without a code"),
  });
});

test("a refusal from the approval page keeps the provider's own reason", () => {
  const outcome = readCallback(
    callback("error=access_denied&error_description=The+user+said+no&state=the-state"),
    STATE,
  );
  expect(outcome).toEqual({ ok: false, message: expect.stringContaining("The user said no") });
});

// Everything below drives a real server on an OS-chosen port on 127.0.0.1:
// loopback, not network. Nothing leaves this machine.
test("a good callback resolves the code and answers with our own page, not Anthropic's", async () => {
  const loopback = startLoopback(STATE);
  if (loopback === null) throw new Error("the loopback server did not start");
  // `localhost`, not the IP literal: the token endpoint refuses the literal.
  expect(loopback.redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
  const response = await fetch(`${loopback.redirectUri}?code=abc123&state=${STATE}`);
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toContain("Approval received");
  expect(response.redirected).toBe(false);
  expect(page).not.toContain("claude.com");
  expect(await loopback.code).toBe("abc123");
});

test("a callback with the wrong state rejects the login rather than exchanging it", async () => {
  const loopback = startLoopback(STATE);
  if (loopback === null) throw new Error("the loopback server did not start");
  const failure = loopback.code.catch((error: unknown) => error);
  expect((await fetch(`${loopback.redirectUri}?code=abc123&state=wrong`)).status).toBe(400);
  const error = await failure;
  expect(error).toBeInstanceOf(ClaudeLoginError);
  expect((error as ClaudeLoginError).restartRequired).toBe(true);
});

test("a login nobody approves gives its port back, and closing an abandoned attempt ends it", async () => {
  const slow = startLoopback(STATE, 10);
  if (slow === null) throw new Error("the loopback server did not start");
  expect(((await slow.code.catch((failure: unknown) => failure)) as Error).message).toContain(
    "in time",
  );

  const abandoned = startLoopback(STATE);
  if (abandoned === null) throw new Error("the loopback server did not start");
  const failure = abandoned.code.catch((error: unknown) => error);
  abandoned.close();
  expect(await failure).toBeInstanceOf(ClaudeLoginError);
});
