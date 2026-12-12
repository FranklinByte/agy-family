# Family branch notes

This repository is our own branch of [xy-tuoren/agy-family](https://github.com/xy-tuoren/agy-family) (MIT), based on upstream v0.7.4.
We maintain it independently: members install and upgrade from our board, not from the npm registry.

## What differs from upstream

- **Account detection**: reads the standalone Antigravity IDE (2.x) sign-in record, and a stale Desktop App
  record no longer forces `mismatch` (`packages/core/src/account.mjs`).
- **Client downloads from the board**: `GET /dl/manifest.json`, `/dl/agy-family.tgz` and
  `/dl/agy-family-X.Y.Z-local.N.tgz` relay the GitHub Release assets of `CLIENT_RELEASE_REPO`
  (`packages/server-core/src/client-download.mjs`, configured in `wrangler.jsonc`).
- **Self-update**: `agy-family update` and a throttled background check after each turn install the board's
  build only if the tarball matches the manifest's size and SHA-256 (`packages/cli/src/self-update.mjs`).
  Opt out with `agy-family autoupdate off` or `AGY_FAMILY_NO_AUTO_UPDATE=1`.
- **Versions**: clients report `X.Y.Z-local.N`; `N` is `LOCAL_BUILD` in `packages/core/src/local-build.mjs`.
- **OAuth client**: not in git. Release tarballs bundle it from the git-ignored
  `packages/core/src/oauth-client.json`.

## Install command for members

```sh
npm i -g https://<board>/dl/agy-family.tgz
agy-family join "agyfam://join?d=..."
```

## Releasing a client build

1. Bump `LOCAL_BUILD` in `packages/core/src/local-build.mjs` and the `-local.N` suffix of `version` in `package.json`.
2. Run the tests (`node --test test/<name>.test.mjs`; on Windows `client-sync` hangs and one `usage-coverage`
   case fails on untouched upstream code too).
3. Commit and push `main` (pushing also redeploys the board through Cloudflare Workers Builds).
4. `node scripts/release-local.mjs --publish` — builds `dist/` and creates the GitHub Release.
   The first time on a machine, pass `--oauth-from <dir of an installed upstream agy-family>` or set
   `AGY_OAUTH_CLIENT_ID` / `AGY_OAUTH_CLIENT_SECRET`.
5. Boards serve the new manifest within about 5 minutes; clients pick it up on their next background check
   (at most every 6 hours) or immediately with `agy-family update`.

Server-only changes need step 3 alone; client-only changes still need a push so the release tag points at the right commit.

## Taking upstream changes

Histories are unrelated (this repo started as an import). Bring upstream changes over as a patch, e.g.
`git diff v0.7.4 v0.7.5 | git apply -3` from a checkout that has upstream as a remote, then resolve conflicts.
