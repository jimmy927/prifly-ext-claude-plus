# prifly-ext-claude-plus

**Private. For its developer only. Never published: not to GitHub as a public
repository, not to an extension list, not to an npm registry.** It does what
prifly's product no longer does, and it relies on prifly APIs that only an
extension installed as a *linked local checkout* is offered. Nothing here is
meant to be installed by anyone else.

This is the first part: account rotation.

## What it does

- **Auto-move at a limit.** When a session stops at a usage limit
  (`api.onLimitHit`), it is continued on the account with the most room
  (`api.continueOn`): every limit that applies under 80 %, the one whose
  fullest limit is lowest first, a tie to the lower weekly one. Never onto a
  login the host refuses (needs logging in again), and only onto a login the
  session's machine has: the host answers a refusal and the next account is
  tried; a refusal is remembered per machine for ten minutes.
- **Move waiting sessions.** A session that stopped before another account had
  room (a new account, a reset, a login back) moves once one does. It polls
  `api.accounts()` every minute, which asks no network, and drops a session
  that works again or ended.
- **Most room for new sessions.** Adds "Most room (claude-plus)" to the
  Accounts dialog's "Next session" select; picked, every new session asks it
  for the account.
- **Setting and status.** Settings → Extensions → Claude plus: "Move sessions
  at a limit" (on by default). Its status line says what it last did:
  `Moved 'fix the bug' to huboten.odi at 14:02`. The chooser stays offered
  with the setting off: it is the reader's own pick.

It does not poll limits from Anthropic, renew tokens, change the User-Agent or
touch cloud sessions; it uses only what the host already holds.

Leave "At a limit, continue on the next account" in the Accounts dialog off
while this runs, so two movers never race.

## What it needs from prifly, and the gaps

It needs prifly with the four linked-checkout members (`api.onLimitHit`,
`api.continueOn`, `api.accountChooser`, features `limit-hit`, `continue-on`,
`account-chooser`): branch `claude-credential-split` of prifly, commit
`d2fb53532` or later. It is not on master yet; the host that loads this must
run that code. On a prifly without them `activate` only sets a status line
saying so.

What `api.accounts()` and `api.session()` do not carry, and what is done
instead:

- No machine per account, no "refused / logged out" flag. The host's
  `continueOn` checks both and refuses with a reason; this extension tries the
  next account on such a refusal (`isAccountRefusal`) and remembers it per
  machine. The ranking itself does not know them, so a login the host would
  skip can be tried first once per ten minutes.
- No list of sessions waiting at a limit. Only the sessions it heard of through
  `onLimitHit` since it was installed are watched (kept in `api.state`, so a
  reload keeps them); a session that stopped before that is not.
- No model per session, so every limit counts, as the product does for an
  unknown model.
- No per-session "continue at the reset" switch (the product's `auto` flag).
- A hit names the account by its local id; two folders of one login on
  different machines show as one entry in `api.accounts()`, so the account a
  session leaves is excluded by that id only.

## Layout

| File | What it is |
|---|---|
| `rotation.ts` | The pure rules: room of an account, the ranking (`mostRoom`, `rankByRoom`), `moveChoices`, which waiting sessions move (`waitsToMove`), refusals per machine. No api |
| `rotator.ts` | The moving: a hit, the poll, the status line. Its api is handed in |
| `index.ts` | `activate(api)`: wires the above to `onLimitHit`, `continueOn`, `accountChooser`, the setting |
| `prifly-extension.json` | Manifest, with the `autoMove` setting |
| `test/` | Tests over `api.accounts()`-shaped fixtures and a fake api |

Pure logic is ported from prifly's `packages/wire/src/account-pick.ts`,
`apps/desktop-host/src/limit-move.ts` and `accounts/continue-on.ts`.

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
