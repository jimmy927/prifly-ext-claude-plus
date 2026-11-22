/**
 * The page the browser lands on once the approval comes home. Ours, not
 * Anthropic's: the Claude Code CLI answers its callback with a redirect to
 * Anthropic's own success page, and doing that here would present their
 * product as the thing the reader just connected.
 *
 * Self-contained on purpose (no fonts, no script, no second request): the
 * server that serves this is closing as it answers.
 */

/** `&` first, or the entities this adds would be escaped again. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STYLE = [
  ":root{color-scheme:light dark}",
  "body{margin:0;min-height:100vh;display:grid;place-items:center;",
  "font:16px/1.5 system-ui,sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:26rem;padding:2rem;text-align:center}",
  "h1{font-size:1.25rem;margin:0 0 .5rem}",
  "p{margin:0;opacity:.75;font-size:.9rem}",
].join("");

/** `detail` may carry the provider's own words about a refusal, so it is escaped. */
export function loopbackPage(headline: string, detail: string): string {
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>Claude plus</title>",
    `<style>${STYLE}</style></head>`,
    `<body><main><h1>${escapeHtml(headline)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`,
  ].join("");
}

/**
 * Deliberately not "connected": the token exchange happens after this page is
 * written and can still fail, so the page reports only what is true here.
 */
export function connectedPage(): string {
  return loopbackPage(
    "Approval received",
    "You can close this window. Prifly will say whether the account connected.",
  );
}

export function refusedPage(reason: string): string {
  return loopbackPage("That did not connect", `${reason} Go back to Prifly and start again.`);
}
