# prifly-ext-claude-plus

**Private. For its developer only. Never published: not to GitHub as a public
repository, not to an extension list, not to an npm registry.** It does what
prifly's product no longer does, and it relies on prifly APIs that only an
extension installed as a _linked local checkout_ is offered. Nothing here is
meant to be installed by anyone else.

Three parts: account rotation, usage polling with token renewal, and Claude
cloud sessions as sidebar rows.

## What it does

- **Auto-move at a limit.** When a session stops at a usage limit
  (`api.onLimitHit`), it is continued on the account with the most room
  (`api.continueOn`): every limit that applies under 80 %, the one whose
  fullest limit is lowest first, a tie to the lower weekly one, judged by the
  session's own `model`. Never onto a login that is `refused` (needs logging
  in again), never onto the session's current `accountId`, and only onto a
  login whose `machineId` is the session's machine (null: this host).
- **Move waiting sessions.** A session stopped at a limit (`limitWait`, also
  one that stopped before the extension loaded) moves once another account
  has room. It polls `api.sessions()` and `api.accounts()` every minute, which
  asks no network. A wait the reader switched off (`limitWait.auto` false) is
  left where it is.
- **Most room for new sessions.** Adds "Most room (claude-plus)" to the
  Accounts dialog's "Next session" select; picked, every new session asks it
  for the account.
- **Setting and status.** Settings → Extensions → Claude plus: "Move sessions
  at a limit" (on by default). Its status line says what it last did:
  `Moved 'fix the bug' to huboten.odi at 14:02`. The chooser stays offered
  with the setting off: it is the reader's own pick.

The rotation itself calls nothing: it uses only what the host already holds
(plus the readings the next part reports).

Leave "At a limit, continue on the next account" in the Accounts dialog off
while this runs, so two movers never race.

## Usage polling and token renewal: the highest ban risk

**These parts carry the highest ban risk on your own accounts.** Unlike the
rotation, they call Anthropic's endpoints from outside the Claude CLI,
presenting themselves as one:

- every 5 minutes, for each login, `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`
  with that login's own access token and the User-Agent
  `claude-cli/<version> (external, cli)` (the version of the installed
  `claude`), which is what makes the "Reset for free" offer come back;
- for a login whose token is expired or answered 401, `POST
  https://platform.claude.com/v1/oauth/token` with `grant_type=refresh_token`
  and the User-Agent `anthropic-sdk-typescript/prifly`, the new tokens written
  back to the login's `.credentials.json` (or the Mac Keychain).

Anthropic can see that this traffic is not the CLI, and a refresh token spent
outside the CLI is a real login change on the account. prifly's product used to
do exactly this and no longer does; it is kept here knowingly, for the
developer's own logins only.

**To turn it off**: Settings → Extensions → Claude plus → untick "Poll usage
and renew tokens". Polling and renewal both stop at once (the next poll does
nothing, no token is touched, no call goes to Anthropic) and the status line
says "Usage polling is off". Uninstalling the extension removes all of it. Rotation keeps working on what
the host reads itself.

Details:

- **Which logins.** Every account of `api.accounts()` on this host
  (`machineId` null) with a `configDir` (`AccountInfo.configDir`, feature
  `rotation-facts`: the login's own folder, or `~/.claude` spelled out for the
  terminal login). Cloud-only logins and another machine's default have a null
  `configDir` and are skipped, as is any login of another machine: the files
  are read here. The email is what `api.limits.report` files the reading under.
- **Pacing.** A login that fails (a 429, offline, a refused token) is asked
  again after 10 minutes, then 20, up to 30, and back to 5 after a good read.
  A failed read is not reported: the host keeps the last good one. A `refused`
  login is not skipped (as prifly's own poller kept reading a local folder's,
  since its organization can allow OAuth again) but is asked only every 30
  minutes.
- **Never races a running Claude Code.** Renewal takes the CLI's own locks
  (`<folder>/.oauth_refresh.lock`, `<folder>.lock`) first; while a Claude Code
  holds one nothing is posted and that login is read again next round. Inside
  the lock the file is read again and a token someone else just renewed is used,
  and a renewed pair is written back (atomically, owner-only) only if the stored
  refresh token is still the one that was spent.
- **Status.** The line reads `Last usage poll 14:05: read 3 of 3 logins` beside
  the rotation's, joined with " · ".
- **Free resets.** The "Reset for free" grants (`cedar_ember`, claude.ai
  Settings → Usage) the same read returns are shown as a status-bar item of
  this extension (the host no longer carries them), e.g. `↺ jimmy, erik: 1 free
  reset each · ends Sat` (or `↺ jimmy 2, erik 1 free resets · ends Sat` when the
  counts differ), its hover one line per account: email, resets left, usable now
  or not, the end in CET (Europe/Stockholm). Updated after each poll; a failed
  read keeps the last value until its end passes, an ended grant is dropped, no
  grant or polling off means no item. Only the CLI logins are shown, not cloud
  accounts.
- **Needs** the linked-checkout `api.limits` (feature `limits-report`).

## Claude cloud sessions: ban risk on the accounts you add

Claude cloud sessions (Anthropic's sandbox, `claude.ai/code`) as real rows in
prifly's sidebar, ported from prifly's `apps/desktop-host/src/cloud/` at commit
`35769708`, which the product no longer has.

**This uses Claude Code's OAuth client id (`9d1c250a-...`) outside Claude
Code**, to log in to an account, to refresh its tokens (User-Agent
`anthropic-sdk-typescript/prifly`) and to call the undocumented sessions API
(`/v1/code/sessions`, `/v1/environments`) and, for logins that have no local
twin, the usage endpoint with the CLI's User-Agent. Anthropic can see that this
traffic is not Claude Code, so there is a **ban risk on every account you add
here**. It is kept knowingly, for the developer's own accounts.

**To turn it off**: Settings → Extensions → Claude plus → untick "Claude cloud
sessions", then reload the extension. Off, `activate` registers no session
source and no tool, starts no timer, makes no call and says "Cloud sessions are
off" in the status line. Unticking "Poll usage and renew tokens" also stops the
cloud logins' usage reads. Removing an account (below) forgets its tokens;
uninstalling the extension removes all of it.

What you get:

- **Sidebar rows.** Every added account's cloud sessions are listed, each
  naming its account (`api.sessionSource`), with the extension's icon. They are
  listed again every minute and when something moves. Rows show the repository
  as `owner/name@branch`, the model, a state (working, idle, waiting on you,
  ended) and, for a session parked on a tool call, a permission card to allow or
  deny. A session's transcript is Claude Code's own stored lines, so prifly draws
  it as it draws a local one; a prompt you type is shown as your own turn.
- **Prompt, answer, archive.** Each goes out with the token of the account that
  created the session (only that account can read or write it); archive also
  archives it on claude.ai.
- **Following.** A session you open that is working is read every 3 seconds and
  prifly is told (`api.sessionSourceChanged(id)`) when it moved; so is a session
  after you prompt it, until its reply is in (at most 15 minutes). The poll ends
  on its own.
- **First listing.** The finished sessions of an account the first time it is
  listed are left out of the sidebar, so adding an account does not pour months
  of old sessions in. Prifly's own version filed them in its archive; a session
  source cannot, so they are simply not listed.
- **New session.** The New session dialog's "Run on" row for Claude plus takes a
  GitHub repository (`owner/name` or its URL) and a branch ("" is the
  repository's default branch, which is read from the API, else `main`) and
  starts as the selected account, on its usual cloud environment: the
  `remote.defaultEnvironmentId` Claude Code's `/remote-env` saved in
  `~/.claude/settings.json`, else the Anthropic-hosted one, else the first that
  is not a Remote Control bridge. The model is the "Cloud session model"
  setting (`default`). A cloud session clones from GitHub, so the branch must be
  pushed; an unpushed one makes a session that fails to clone and its row says
  so (prifly's own dialog checked the checkout first; a session source is not
  given one).
- **`cloud_start` tool.** `mcp__prifly__cloud_start` starts one from another
  session, with the old `start_session` `cloud` option's arguments flat:
  `account` (email), `repo`, `branch`, optional `environment` (id or name), plus
  `prompt`, optional `name` and `model`. It answers with the session id, name,
  account and claude.ai URL. The old tool also folded the new session under the
  caller; a session source has no parent link, so it appears beside the others
  and never wakes its starter.
- **Usage per account.** A cloud login whose email no local login has is read
  every 5 minutes with its own token, the same pace and doubling as the CLI
  logins', and reported with `api.limits.report` under its email. A login with a
  local twin is not asked twice.

### Add and remove an account

Open the **"Claude cloud accounts"** launcher (cloud icon):

- **"Add a Claude account…"** opens `claude.com` in your browser; approve, and
  the browser comes back to a one-shot server on `http://localhost:<port>/callback`
  (PKCE, and the `state` is checked). The tokens go into `api.secrets`, sealed
  with the vault's device key, never SQLite. If the browser cannot be opened a
  dialog shows the address.
- **"Add a Claude account by pasting the code…"** is the fallback for a browser
  that cannot reach this machine: approve at the address the dialog shows and
  paste the `code#state` the page gives.
- Add several accounts; an account added again is refreshed, not duplicated. The
  newest login is the one new sessions start as. An account row's menu has **Use
  for new cloud sessions** and **Remove** (forgets its tokens; its sessions
  leave the sidebar). A row that says "Sign in again" had its refresh token
  refused: add it again.

Details: tokens are `cloud.account.<id>` in `api.secrets` (the id is local; the
email is inside), refreshed 5 minutes before expiry by one refresh at a time
per account (a refresh token is single use). Every call is paced at least 300
ms apart per account, and a 429 backs off per endpoint family.
**Needs** features `session-source` and `secrets` (prifly `35769708` or later,
linked checkout); without them the status line says so and nothing else runs.

## What it needs from prifly

Prifly's branch `claude-credential-split`, commit `1259b73f` or later (not on
master yet; the host that loads this must run that code). It needs the four
linked-checkout members (`api.onLimitHit`, `api.continueOn`,
`api.accountChooser`; features `limit-hit`, `continue-on`, `account-chooser`)
and the feature **`rotation-facts`**: `AccountInfo.machineId` and `refused`,
`ExtensionSession.accountId`, `model` and `limitWait`. Without them `activate`
only sets a status line saying what is missing. Cloud sessions need the
features `session-source` and `secrets` (commit `35769708` or later) and are
checked separately: a prifly without them still rotates.

The session's `machine` and an account's `machineId` are taken to be the same
machine ids (a `Machine` id such as "wsl-ubuntu-20.04", null for this host).
The chooser answers only this host's logins: a new session starts here.

## Layout

| File                    | What it is                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rotation.ts`           | The pure rules: room of an account, the ranking (`mostRoom`, `rankByRoom`), `moveChoices`, which waiting sessions move (`waitsToMove`), machine filter. No api                                                                                                                                    |
| `rotator.ts`            | The moving: a hit, the poll, the status line. Its api is handed in                                                                                                                                                                                                                                |
| `anthropic.ts`          | Every network call (usage read, token refresh) with an injected `fetch`, and the parsing of limits and `cedar_ember` free resets                                                                                                                                                                  |
| `credentials.ts`        | Reading and atomically writing a login: `.credentials.json`, or the Mac Keychain                                                                                                                                                                                                                  |
| `renewal.ts`            | Token renewal under the CLI's own lock                                                                                                                                                                                                                                                            |
| `usage.ts`              | One login's read: token, renewal on expiry or 401, the usage call                                                                                                                                                                                                                                 |
| `poller.ts`             | The 5-minute poll: pacing, `api.limits.report`, the status part                                                                                                                                                                                                                                   |
| `freeResets.ts`         | The free resets as a status-bar item: the last value per email, the expiry, the line and tooltip text. Pure, no api                                                                                                                                                                               |
| `index.ts`              | `activate(api)`: wires the above to `onLimitHit`, `continueOn`, `accountChooser`, `limits.report`, the settings, and the cloud part; the launcher exports                                                                                                                                         |
| `cloud/`                | Cloud sessions: `oauth`, `loopback`, `login`, `accounts` (tokens in `api.secrets`), `session-api`, `rows`, `transcript`, `follow`, `state`, `start`, `environments`, `permission`, `first-listing`, `usage`, `source` (the `SessionSource`), `tool` (`cloud_start`), `launcher`, `index` (wiring) |
| `prifly-extension.json` | Manifest, with the `autoMove`, `pollUsage`, `cloudSessions` and `cloudModel` settings, the icon and the accounts launcher                                                                                                                                                                         |
| `test/`                 | Tests over `api.accounts()`-shaped fixtures, a fake api, temp config folders and a fake `fetch` (no test touches `~/.claude` or the network)                                                                                                                                                      |

Pure logic is ported from prifly's `packages/wire/src/account-pick.ts`,
`apps/desktop-host/src/limit-move.ts` and `accounts/continue-on.ts`; polling and
renewal from `status/usage.ts`, `usage-poll.ts`, `cli-credentials.ts` and
`cli-token.ts` at prifly master `b7712abf`; cloud from `apps/desktop-host/src/cloud/` at `35769708`.

## Install it in prifly (Windows host)

prifly's host runs on Windows from `C:\Users\jimmy\src\prifly`, and an
extension loads inside the host's process, so it is linked from a
Windows-side clone, not from WSL. The host reads
`%LOCALAPPDATA%\prifly\host\extensions` (`C:\Users\jimmy\AppData\Local\prifly\host\extensions`);
a folder there that is a link (`lstat` says symbolic link; a junction counts)
is a linked checkout and is offered the four APIs. The existing linked ones,
`prifly-ext-mastodon` and `prifly-ext-telegram`, are junctions to
`C:\Users\jimmy\src\prifly-ext-*`. There is no build step: the host runs
`index.ts` with Bun, and nothing is imported at run time apart from
`import type`s, so no `bun install` is needed there either.

In PowerShell:

```powershell
# 1. Clone it on the Windows side, beside the other extensions
git clone https://github.com/jimmy927/prifly-ext-claude-plus.git C:\Users\jimmy\src\prifly-ext-claude-plus

# 2. Link it into the host's extensions folder (a junction needs no admin)
New-Item -ItemType Junction `
  -Path  "$env:LOCALAPPDATA\prifly\host\extensions\prifly-ext-claude-plus" `
  -Target "C:\Users\jimmy\src\prifly-ext-claude-plus"
```

3. The prifly under `C:\Users\jimmy\src\prifly` must be on
   `claude-credential-split` (or master once it has landed there), and the
   host restarted or reloaded, so the four members exist.
4. In prifly: Settings → Extensions, enable "Claude plus". Then ask a session
   for `mcp__prifly__extension_status`: `commit.sha` is the checkout's HEAD
   once the code is live, and its status line reads "Auto-move is on".
5. To use the chooser: Accounts dialog, "Next session", pick
   "Most room (claude-plus)".

A linked extension is never updated by prifly: `git pull` in
`C:\Users\jimmy\src\prifly-ext-claude-plus`, then the update banner's Reload.

## Develop

`bun install` pulls the types from the prifly checkout named in `package.json`
(`file:/home/jimmy/src/prifly.worktrees/claude-credential-split/packages/extension-api`,
a copy: run `bun install` again after that branch moves; switch to the
published `@prifly/extension-api` tag when the members are on master). `bun.lock`
is not committed, since it records that path. The system `node` here is too old
for `tsc`, so run through Bun:

```sh
bun test
bun --bun run typecheck
bun --bun run check      # biome
```
