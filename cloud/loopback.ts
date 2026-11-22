/**
 * The loopback server the approval page redirects back to: how the real
 * Claude Code CLI logs in. A server on 127.0.0.1 with an OS-chosen port,
 * `redirect_uri=http://localhost:<port>/callback`, and the authorization code
 * arriving as a query parameter instead of something a human copies. The
 * paste flow stays as the fallback for when no port can be had (`login.ts`).
 *
 * The port is held only as long as one approval can reasonably take.
 */

import { connectedPage, refusedPage } from "./loopback-page";
import { ClaudeLoginError } from "./oauth";

/** The path the authorize URL promises, exactly as the CLI's own callback uses. */
export const CALLBACK_PATH = "/callback";

/**
 * The host the browser is sent to: `localhost`, not the IPv4 literal. The
 * token endpoint refuses the literal outright (measured: `400 invalid_grant:
 * Invalid 'redirect_uri' in request`), while a `localhost` redirect connected
 * the account on the same machine; Chrome tries both address families, so it
 * reaches a socket in WSL either way.
 */
const REDIRECT_HOST = "localhost";

/** How long a started login may hold its port: long enough for a real approval, not for a day. */
export const LOOPBACK_TIMEOUT_MS = 5 * 60_000;

export type Loopback = {
  /** What the authorize URL must carry AND what the exchange must repeat, byte for byte. */
  redirectUri: string;
  /** The authorization code once the browser brings it home; rejects with `ClaudeLoginError`. */
  code: Promise<string>;
  /** Give the port up now: the attempt was replaced, or it is over. */
  close: () => void;
};

/** What one callback request turned out to be. */
export type CallbackOutcome = { ok: true; code: string } | { ok: false; message: string };

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

// The executor runs synchronously, so the no-op seeds are never the ones called.
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Read one callback request. The `state` check is the whole security of this:
 * the port is open to anything on this machine, and without it any local
 * process could hand us a code of its own choosing and have it exchanged.
 */
export function readCallback(rawUrl: string, expectedState: string): CallbackOutcome {
  const params = new URL(rawUrl).searchParams;
  const refusal = params.get("error");
  if (refusal !== null) {
    // The provider's own words name the real reason; ours would only say that something went wrong.
    const detail = params.get("error_description") ?? refusal;
    return { ok: false, message: `The approval was refused: ${detail}.` };
  }
  if (params.get("state") !== expectedState) {
    return { ok: false, message: "That approval does not belong to the login Prifly started." };
  }
  const code = params.get("code") ?? "";
  if (code === "") return { ok: false, message: "The approval came back without a code." };
  return { ok: true, code };
}

function page(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

type Listener = { port: number; stop: () => void };

function listen(
  expectedState: string,
  answer: Deferred<string>,
  isDone: () => boolean,
): Listener | null {
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => respond(request, expectedState, answer, isDone),
    });
    if (server.port === undefined) {
      void server.stop();
      return null;
    }
    return { port: server.port, stop: () => void server.stop() };
  } catch {
    // Nothing to recover: the caller falls back to the paste flow on the null.
    return null;
  }
}

function respond(
  request: Request,
  expectedState: string,
  answer: Deferred<string>,
  isDone: () => boolean,
): Response {
  if (new URL(request.url).pathname !== CALLBACK_PATH) return new Response("", { status: 404 });
  // A second callback after the first was answered: the login is already decided.
  if (isDone()) return page(refusedPage("That login is already finished."), 409);
  const outcome = readCallback(request.url, expectedState);
  if (!outcome.ok) {
    answer.reject(new ClaudeLoginError(outcome.message, true));
    return page(refusedPage(outcome.message), 400);
  }
  answer.resolve(outcome.code);
  return page(connectedPage(), 200);
}

/** Listen for one callback, or return null when no port can be had. */
export function startLoopback(
  expectedState: string,
  timeoutMs: number = LOOPBACK_TIMEOUT_MS,
): Loopback | null {
  const answer = deferred<string>();
  let done = false;
  const server = listen(expectedState, answer, () => done);
  if (server === null) return null;

  const finish = (): void => {
    done = true;
    clearTimeout(timer);
    // A tick late on purpose: this runs from the promise's own `finally`,
    // inside the handler that produced the response the browser is still being
    // handed, and stopping there can race the write of its body.
    setTimeout(() => server.stop(), 0);
  };
  const timer = setTimeout(() => {
    if (done) return;
    finish();
    answer.reject(
      new ClaudeLoginError("the login was not approved in time: start a new one", true),
    );
  }, timeoutMs);
  timer.unref();

  const settled = answer.promise.finally(finish);
  return {
    redirectUri: `http://${REDIRECT_HOST}:${server.port}${CALLBACK_PATH}`,
    code: settled,
    close: () => {
      if (done) return;
      finish();
      answer.reject(new ClaudeLoginError("the login was replaced by a newer one", true));
    },
  };
}
