# Family branch notes

This repository is our own branch of [xy-tuoren/agy-family](https://github.com/xy-tuoren/agy-family) (MIT), based on upstream v0.7.4.
We maintain it independently: members install and upgrade from our board, not from the npm registry.

Design goals, in order: (1) members who did nothing wrong must never be locked or mis-billed because someone
else's usage is missing; (2) after the first install, fixing things must not require any action from members.

## What differs from upstream

- **Account detection** (`packages/core/src/account.mjs`): reads the standalone Antigravity IDE (2.x) sign-in
  record; when the Desktop App and the IDE disagree, the one on the bound account wins.
- **Self-managed install** (`packages/cli/src/managed-install.mjs`, `packages/cli/bin/launch.mjs`): the npm
  package is only a bootstrap. On first run the client copies itself to `~/.config/agy-family/app/builds/<dir>`
  and points Antigravity hooks at the stable `app/launcher.mjs`. Upgrades unpack a new build next to the running
  one, self-test it, then flip `app/current.json`; the previous build is kept and the launcher falls back to it
  if the current one cannot load. No npm and no administrator rights are involved. Hook invocations always fail
  open (empty response, exit 0).
- **Self-update** (`packages/cli/src/self-update.mjs`): `agy-family update` and a throttled background check
  after each turn (at most every 6 h) fetch `<board>/dl/manifest.json`, download the tarball from the board,
  and install it only if size and SHA-256 match. Never downgrades. Opt out: `agy-family autoupdate off` or
  `AGY_FAMILY_NO_AUTO_UPDATE=1`.
- **Channels**: `stable` (default) and `canary` (`agy-family autoupdate channel canary`). New builds go to
  canary first; the manager's machine is the canary.
- **Client downloads from the board** (`packages/server-core/src/client-download.mjs`): `/dl/manifest.json`,
  `/dl/manifest-canary.json`, `/dl/agy-family.tgz`, `/dl/agy-family-X.Y.Z-local.N.tgz` relay the GitHub Release
  assets of `CLIENT_RELEASE_REPO` (set in `wrangler.jsonc`).
- **Device self-check** (`packages/cli/src/diagnostics.mjs`, `packages/server-core/src/device-diag.mjs`):
  each device reports its build, update health, hook state and whether each local sign-in record matches the
  bound account — no emails, hashes or paths. Stored in table `device_diagnostics`, shown by
  `agy-family devices` (manager) and in `/api/admin/overview` (`devices[].diag`).
- **Unverified-peer safeguard** (`usage-coverage.mjs`, `quota-reconcile.mjs`, `caps-lock.mjs`): a member seen
  syncing from a non-family account during a quota cycle has unknown consumption for that cycle. While such a
  peer exists, other members are auto-locked only at `UNVERIFIED_PEER_LOCK_FACTOR` (2×) of their own quota
  instead of 1×, because proportional attribution may be inflating their share.
- **Family notices** (`packages/server-core/src/notices.mjs`, `ui/script-notices.mjs`, `ui/styles-notices.mjs`):
  the admin posts plain-text notices under 家庭组管理 → 公告管理 (`/api/admin/notices`); everyone who can open the
  board reads them from the 公告 button or at `/notices` (`GET /api/notices`, same access rule as the board).
  Each board refresh carries a small summary (`notices` in `/api/board`) that drives the unread dot and the
  one-line banner (pinned notice, or the newest unread one). Text is escaped; only http(s) URLs become links.
  Table `notices`. Server-only: no client release is needed for it.
- **Versions**: clients report `X.Y.Z-local.N`; `N` is `LOCAL_BUILD` in `packages/core/src/local-build.mjs`.
- **OAuth client**: not in git. Release tarballs bundle it from the git-ignored
  `packages/core/src/oauth-client.json`.

## Install command for members

```sh
npm i -g https://<board>/dl/agy-family.tgz
agy-family join "agyfam://join?d=..."     # only for members who have not joined yet
```

Existing members only need the first line; their next Antigravity turn migrates them.

## Releasing a client build

1. Bump `LOCAL_BUILD` in `packages/core/src/local-build.mjs` and the `-local.N` suffix of `version` in `package.json`.
2. Run the tests: `node --test test/<name>.test.mjs` for `local-branch core host hook server sync-interval
   worker-adapter`. On Windows `client-sync` hangs and one `usage-coverage` case fails on untouched upstream code too.
3. Commit and push `main` (pushing also redeploys the board through Cloudflare Workers Builds, about a minute).
4. `node scripts/release-local.mjs --publish` — builds `dist/` and publishes to the **canary** channel.
   The first time on a machine, pass `--oauth-from <dir of an installed upstream agy-family>` or set
   `AGY_OAUTH_CLIENT_ID` / `AGY_OAUTH_CLIENT_SECRET`.
5. On the canary machine: `agy-family update`, use it for real, check `agy-family devices`.
6. `node scripts/release-local.mjs --promote` — the build becomes stable. Boards serve it within ~5 minutes;
   member clients pick it up on their next background check.

Server-only changes need step 3 alone. Never promote a build that has not run on the canary machine: a broken
stable build is the one failure members would have to fix by hand.

## Taking upstream changes

Histories are unrelated (this repo started as an import). Bring upstream changes over as a patch, e.g.
`git diff v0.7.4 v0.7.5 | git apply -3` from a checkout that has upstream as a remote, then resolve conflicts.
