# prifly-ext-claude-plus

**Private. For its developer only. Never published: not to GitHub as a public
repository, not to an extension list, not to an npm registry.** It does what
prifly's product no longer does, and it relies on prifly APIs that only an
extension installed as a _linked local checkout_ is offered. Nothing here is
meant to be installed by anyone else.

This is the first part: account rotation.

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

It does not poll limits from Anthropic, renew tokens, change the User-Agent or
touch cloud sessions; it uses only what the host already holds.

Leave "At a limit, continue on the next account" in the Accounts dialog off
while this runs, so two movers never race.

## What it needs from prifly

Prifly's branch `claude-credential-split`, commit `1259b73f` or later (not on
master yet; the host that loads this must run that code). It needs the four
linked-checkout members (`api.onLimitHit`, `api.continueOn`,
`api.accountChooser`; features `limit-hit`, `continue-on`, `account-chooser`)
and the feature **`rotation-facts`**: `AccountInfo.machineId` and `refused`,
`ExtensionSession.accountId`, `model` and `limitWait`. Without them `activate`
only sets a status line saying what is missing.

The session's `machine` and an account's `machineId` are taken to be the same
machine ids (a `Machine` id such as "wsl-ubuntu-20.04", null for this host).
The chooser answers only this host's logins: a new session starts here.

## Layout

| File                    | What it is                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rotation.ts`           | The pure rules: room of an account, the ranking (`mostRoom`, `rankByRoom`), `moveChoices`, which waiting sessions move (`waitsToMove`), machine filter. No api |
| `rotator.ts`            | The moving: a hit, the poll, the status line. Its api is handed in                                                                                                   |
| `index.ts`              | `activate(api)`: wires the above to `onLimitHit`, `continueOn`, `accountChooser`, the setting                                                                        |
| `prifly-extension.json` | Manifest, with the `autoMove` setting                                                                                                                                |
| `test/`                 | Tests over `api.accounts()`-shaped fixtures and a fake api                                                                                                           |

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
