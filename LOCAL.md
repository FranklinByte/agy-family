# Family branch notes

This repository is our own branch of [xy-tuoren/agy-family](https://github.com/xy-tuoren/agy-family) (MIT), based on upstream v0.7.4.
We maintain it independently: members install and upgrade from our board, not from the npm registry.

Design goals, in order: (1) members who did nothing wrong must never be locked or mis-billed because someone
else's usage is missing; (2) after the first install, fixing things must not require any action from members.

## What differs from upstream

- **Account detection** (`packages/core/src/account.mjs`): reads the standalone Antigravity IDE (2.x) sign-in
  record; when the Desktop App and the IDE disagree, the one on the bound account wins.
- **The Desktop App's live account** (client 1.0.10, `readEmailFromDesktopHub`): `agy.onboarding.lastLoginUsername`
  in `app_storage.json` does not change when the account is switched in the app's settings (a member switched on
  2026-12-14 and kept being reported on the family account). While the app is open its language server writes
  `~/.gemini/antigravity/daemon/hub_<port>.json` (port, CSRF token) and answers `GetUserStatus` on 127.0.0.1 with
  the signed-in user; that answer decides the desktop surface and wins over both stored records. The hash of the
  last answer is kept 10 minutes (`desktop-hub.json`) for a slow answer while the app is open. On another account a
  device sends the family quota slot only if it was read in the last 3 minutes. Server side, the owner can take a
  device off the family account from a given time (`account_overrides`, commit c606820).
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
  `/dl/manifest-canary.json`, `/dl/agy-family.tgz`, `/dl/agy-family-X.Y.Z.tgz` relay the GitHub Release
  assets of `CLIENT_RELEASE_REPO` (set in `wrangler.jsonc`).
- **Device self-check** (`packages/cli/src/diagnostics.mjs`, `packages/server-core/src/device-diag.mjs`):
  each device reports its build, update health, hook state and whether each local sign-in record matches the
  bound account — no emails, hashes or paths. Stored in table `device_diagnostics`, shown by
  `agy-family devices` (manager) and in `/api/admin/overview` (`devices[].diag`).
- **Device status on the board** (`packages/core/src/device-health.mjs`, `ui/script-devices.mjs`): next to each
  member's name the board says whether their devices run the family build (`原版 · 需换新版`, `待自动更新`,
  `新版`, `未安装客户端`; devices unseen for 7 days are not nagged about). For the owner, 家庭组管理 → 家庭成员
  opens with a 设备状态 overview (every device, its version and self-check issues) and a 复制提醒文字 button that
  produces a ready-to-paste reminder naming the members and the install command; a one-line banner on the
  board points there while any device is still on the upstream client. `/api/board` carries
  `clientBuilds.stable` and `recentDevices[].clientVersion`; `/api/admin/overview` carries `clientBuilds`.
- **Error reporting** (`packages/core/src/scrub.mjs`, `packages/cli/src/error-log.mjs`): failures the client
  swallows (hooks fail open, background sync, auto-update, notices, launcher rollbacks via
  `app/launch-error.json`) go to `~/.config/agy-family/error-log.json` (deduplicated, ≤ 20, ≤ 7 days) and the
  newest ride in the self-check (`diag.errs`). A failed background sync also posts the self-check on its own
  (`POST /api/member/report`, at most every 10 min). Everything passes `scrubDiagnosticText` on the device and
  again on the board: no e-mails, tokens, hashes, invite links, user names in paths, or paths outside a short
  allow-list (agy-family, `~/.gemini`, Antigravity and Node.js locations).
- **Remote diagnosis**: the owner clicks 请求详细诊断 in 家庭组管理 → 家庭成员 (or runs
  `agy-family diagnose <name> --request`). The family feed carries `diagRequestedAt`; each of the member's
  devices uploads one detailed report (install, hooks, update and sync state, Antigravity folders, full error
  log) after its next turn. Read it with 诊断报告 in the console (copyable) or `agy-family diagnose <name>`.
  Tables: `device_diagnostics.report_json/report_at`, `diag_requests` (requests expire after 24 h).
- **No unverified-peer safeguard** (removed 2026-12-13, owner's decision): a member seen on a non-family account no
  longer raises anyone else's lock threshold; everyone is locked at their own share. Unexplained consumption is
  surfaced as evidence instead (next item).
- **Shares judged without waiting for Google** (2026-12-14, after a runaway Claude session took ~45% of the weekly
  pool in minutes): Google's pool figure can trail usage by half an hour, and a share used to be built only from
  usage up to the moment the current figure was first seen. Usage reported after that moment now counts at once, at
  the cycle's own rate (pool points per reference dollar; `poolPctPerUsd`, this family's defaults until the cycle
  has data). The board also sends each member, per pool, what is left (`budget`: points, dollars, dollars per step)
  in `/api/member/status` and `/api/sync`, only under the auto-lock policy.
- **Stopping a running session** (client 1.0.9, `packages/cli/src/hook.mjs`): Antigravity runs `PreInvocation`
  before every model call, including each follow-up inside a turn and every call a subagent makes (subagents have
  their own `conversationId` under the same `rootConversationId`; spawning one is the `invoke_subagent` tool). A
  lock now stops any of them, not only the start of a turn. Between syncs the client also counts its own calls per
  pool (`pool-steps.log`, one appended line per call) and stops the pool once steps × dollars-per-step reach what
  the board said was left. Checked with Antigravity CLI 1.5.16: a mid-turn `terminate` ends the turn with
  `TERMINAL_CUSTOM_HOOK` and the conversation can be continued; a stopped subagent stops the same way. What no
  client can stop: hooks switched off, or the family account used where the client is not installed — those show
  up in 额度核对 instead. The hook contract is documented inside Antigravity's `language_server` binary (Hooks
  Guide: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop).
- **What the guard did, and whether the client is the released one** (1.0.12–1.0.13): stopped calls are kept on the
  device (`guard-log.jsonl`: why, where, pool, steps, dollars per step, dollars left) and each check's duration
  (`hook-times.log`; over 4 s also a `HOOK_SLOW` error). The self-check carries the 7-day stop count and latest stop,
  whether the running Desktop App answered (`acct.hub`), a withheld pre-switch quota slot (`acct.qw`), the installed
  code fingerprint (`code`, from `core/code-fingerprint.mjs`: packages/cli + packages/core script/JSON files), whether
  the launcher is the build's own and where the hooks point. The release script writes the fingerprint into the
  manifest (`codeFp`); the board keeps every release's (`client_build_fps`), sets `codeOk` itself and records a
  mismatch, a replaced launcher, a disabled hook or one pointing elsewhere as `client.modified` / `hook.off`
  evidence (once a day per device). The owner's detailed report adds the stop list, figures, timing and the
  Desktop App hub facts. Someone who edits the client can also fake its report; the backstop stays Google's pool
  figures (额度核对, which also sums the recorded unclaimed drops by member: on another account / out of touch /
  synced with no family use).
  1.0.17 to 1.0.19 were packed with CRLF and npm turns the CRLF after a bin file's `#!` line into LF, so an untouched
  `npm i -g` copy had another fingerprint (a false `client.modified` for tpry344, 2026-12-23): `isReleaseCode` in
  `client-download.mjs` knows those three. Since then `.gitattributes` keeps the tree on LF and the release script refuses CRLF.
- **Moved conversations** (`evaluateSessionWatermarks`): when an original goes away and its branch or Side Question copy
  goes on, the client counts the shared steps under the copy. A vanished or shrunken conversation is no `session.wipe`
  when one conversation of the same report gained at least its steps and tokens. Seen 2026-12-23 (130 steps became 130 + 7).
- **Deleted conversations are no risk** (`routes/sync.mjs`, 2026-12-25): what was reported stays counted, so `odometer.shrink`,
  `session.wipe` and a `bucket.rollback` in the same sync as a deletion are `info` (no flag, no alert, once in six hours).
  correxcqo9's tools create and delete conversations all day: 13 high-risk records in one morning, while the pool matched the
  reports to 0.2 points. Still `high`: an hour that shrank with nothing deleted, a conversation that got shorter. `warn`: half of
  all history gone at once. Known gap: usage in an hour after a deletion in that hour is hidden behind the kept maximum until it
  exceeds it (only the client can tell; the daily reconciliation would show it).
- **Open to the internet** (security review 2026-12-25, tests in `test/public-board.test.mjs`): visitors get no e-mail address, not
  even masked (names are the beginning of the address). A notice confirmed without a sign-in is stored as `claimed`: it never
  silences the pop-up for the real member, and the owner sees 没登录. `scrubDiagnosticText` cuts the text before filtering (half
  a megabyte of brackets blocked the board for minutes). Plain http is redirected by nginx (below).
- **本周期 = the weekly quota window** (`getPeriodWindow(..., { weeklyResetAt })`, `stats/board.mjs`): the board's
  default range since 2026-12-14 (owner's request — the page used to open on 今日, which looked like a reset at
  midnight). It runs from Google's last weekly reset to now; without a known reset it falls back to the monthly
  cycle, which caps and alerts still use.
- **Quota precision and archive**: Google reports the remaining share with 7–8 significant digits (0.8726823). Since
  1.0.8 the client keeps it (it used to round to 0.0001 of the fraction) and the board keeps 0.00001% (it used to
  round to 0.1%; the page still rounds for display). Every family-account reading a device sends — all four pools —
  is archived in `quota_reading_log` (400 days; unchanged repeats from one device at most every 10 min; hand-typed
  figures excluded); 额度核对 → 导出读数存档 downloads the last 30 days as CSV (`GET /api/admin/quota-readings`).
  The board's sync interval was lowered to 60 s on 2026-12-13 so active devices read the quota every minute.
  Correction (12-22): only `quota_reading_log` holds the full precision. `quota_readings` (the lows, also used for the evidence)
  is rounded to 0.1, so the evidence threshold in effect is 0.3 points, not 0.05. Left so: finer lows would be noise. A drop
  the server's readings show as back within three hours is no evidence, and an incident is recorded once.
- **Unclaimed quota drops = evidence** (`stats/quota-audit.mjs`, 家庭组管理 → 证据与对账, `GET /api/admin/quota-audit`),
  reworked 2026-12-18 for the owner's plan to seat a 6th Google-family member who must not use Antigravity (no client
  for them; "上车不能用反重力，违者清退"): with every Antigravity user's devices on the client, quota that disappears
  while nobody reports anything is someone using the family account without it.
  - Rule, no $→% rate anywhere: an interval between two accepted readings (`quota_readings`, which only keeps new lows
    within a reset window) is unclaimed only if **no usage at all** of that pool was reported for any hour touching
    [drop start − 30 min, reading + 15 min) (`CLAIM_LOOKBACK_MS`, `CLOCK_SLACK_MS`), by anyone (removed or departed
    members too; a model the board cannot place counts for every pool). Neighbouring unclaimed intervals join into a
    stretch, listed from 0.05% (full precision) / 0.3% (0.1-rounded). Stretches where somebody was using the pool are
    never judged: the old median-rate audit called four busy stretches "unclaimed" (rate 0.023 %/$ vs the board's
    ~0.066; per-stretch drop/claim varies over 5×). Replayed on the live readings (12-14 … 12-18): 163 Gemini and 19 Claude drops,
    every one had usage within ±30 min; 0 flagged.
  - The look-back was 2 h until 2026-12-22. On all 374 drops of both boards 30 min gives no false call (0 min neither). It widens
    the time in which hidden use shows only a little (Gemini, last week: board one 15 → 22%, board two 0 → 2%): what hides it is
    that somebody is nearly always using the pool. Records are refreshed with every server reading too, not only with syncs.
  - Why new lows only: devices send stale cached values, and Google's weekly figure sometimes creeps back up
    (12-18 14:15 → 15:42: 17.83% → 18.20% with the 5 h pool unchanged). A drop in the new-lows series is quota spent;
    drops hidden after such a rise are missed (conservative).
  - Each stretch lists every member's devices (synced past it / on another account / out of touch / no client /
    `waiting` while a device may still upload, 24 h) plus the readings and who read them, and `unaccounted`: the
    devices or people that cannot be ruled out. Members who joined after the stretch are not listed.
  - **Kept for good** in `quota_evidence` (no retention): recorded once when a stretch turns `unclaimed`, updated while
    it grows, marked `cleared_at` / `claimed-later` (never deleted) if late usage explains it. A new record pushes
    one webhook alert (`quota.unclaimed`, only if a webhook is set — none on the live board) and raises a red banner on
    the owner's board (`payload.quotaEvidence`, admin only) with 查看证据 / 知道了 (`POST /api/admin/quota-evidence/ack`;
    records stay). Refreshed after member syncs at most every 10 min (`maybeRefreshQuotaEvidence`, deferred) and on
    every open of 额度核对. 复制证据 gives the text for the members' group. Nothing is taken from anyone's share.
- **Account incidents** (`stats/account-incidents.mjs`, 2026-12-22, owner: "把账号搞封了，能否记录…依次是谁在用"). When the server
  reader fails, `scripts/server-quota-reader.mjs` posts agy's own words to `POST /api/admin/quota-reader-failure` (scrubbed of
  addresses, tokens, query strings). `classifyReaderError` tells tos / verify / ineligible / denied / signin / network / other
  apart (wording taken from the agy 1.6.1 binary and users' reports; a real block has not been seen here). A block is written
  down at once, a lost sign-in or unknown error from the second failure on (a suspended Google account may look like that), a
  dead network never. Kept for good in `account_incidents`: the 72 hours before, by ten minutes (from `quota_usage_marks`), by
  hour, order of last use, devices, accounts, addresses, tampering, unclaimed drops. Rebuilt for a day while uploads still
  arrive. The owner's page says what is wrong; the owner can also keep a record by hand (a member's own account was blocked:
  the client does not recognise that yet). The page always says that the last user need not be the one to blame.
- **Daily reconciliation** (`stats/quota-daily-check.mjs`): per Beijing day, what the Gemini week lost for good (server readings,
  dips given back, resets inside the day) against reported usage x 0.044 points per weighted dollar (`quotaReferenceRate`).
  The first three days with server readings: 15.4/15.2, 6.6/6.9, 5.3/6.2. Suspicious from 4 points and 30%, or over the last
  seven judged days from 5 points and 20% (hiding any one member's usage of 12-19..21 is caught by the week, big days by the
  day). Waits a day for devices that have not synced; never touches a share; over nearly every day = Google changed the quota.
- **What is kept**: ten-minute marks, account states and addresses 400 days. Deleting a member first files their devices,
  accounts, addresses, events and 120 days of hourly usage in `removed_member_records` (400 days, no e-mail, no token); if
  that fails nothing is deleted. All of it, with 无人认领的额度, is in the console under 证据与对账 (`ui/script-evidence.mjs`).
- **Family notices** (`packages/server-core/src/notices.mjs`, `ui/script-notices.mjs`, `ui/styles-notices.mjs`):
  the admin posts plain-text notices under 家庭组管理 → 公告管理 (`/api/admin/notices`); everyone who can open the
  board reads them from the 公告 button or at `/notices` (`GET /api/notices`, same access rule as the board).
  Text is escaped; only http(s) URLs become links. Tables `notices`, `notice_acks`.
- **Expired notices** (`expired` column, 公告管理 → 标为过期 / 恢复): kept for the record, but no pop-up, no banner or
  unread dot, listed last and greyed out; expiring also unpins it and turns off `remind`.
- **Must-read notices** (`remind`, on by default): the board pops them up on every visit until the visitor
  clicks 不再提醒 (`POST /api/notices/ack`; stored per member when signed in, else in the browser). Notices are
  web-only on purpose (the owner decided interrupting Antigravity is too much): the board never sends them to
  clients (`family.notices` is always empty, which also keeps clients 1.0.2–1.0.5 from showing them), and
  1.0.6+ clients have no code to display them. `POST /api/member/notices/ack` is still accepted from old clients.
- **Family feed** (`packages/server-core/src/family-feed.mjs`, `packages/cli/src/family-feed.mjs`): every
  `/api/member/status` probe (at most once a minute, at the start of a turn) and every `/api/sync` response
  carries `family: { notices: [], build: { stable, canary }, diagRequestedAt? }`. Build labels come from
  `sharedClientBuilds` (instance memory + table `client_builds`, so every Worker instance agrees).
- **Immediate upgrades**: when `family.build` names a build newer than the running one, the background worker
  upgrades right away instead of waiting for the 6 h periodic check (`hintLabel` in `maybeAutoUpdate`; the same
  build is retried at most every 30 min, a failed install backs off 2 h). The board reads the labels from the
  release manifests it already relays (5 min cache), so a promoted build reaches an active member within
  minutes, between two turns. The check also runs after every background sync (a busy member keeps the
  worker alive for as long as turns keep coming), and an upgraded worker hands its queue to one running the
  new build (`shouldExit` in `drainPendingSync`).
- **One-command switch-over** (`packages/cli/bin/postinstall.mjs`): after `npm i -g --allow-remote=all <board>/dl/agy-family.tgz`
  the package's postinstall runs one sync through the launcher, which moves the build into the self-managed
  install, re-points the Antigravity hooks and reports in. Skipped under root/sudo (files would be root-owned);
  then the same happens on the member's next turn. Failures never fail the install.
- **Versions**: the family branch has its own plain version number, starting at `1.0.0`: `FAMILY_VERSION` in
  `packages/core/src/local-build.mjs` (= `version` in `package.json`). That is what clients report, what the
  board shows, the release tag (`v1.0.0`) and the tarball name. Upstream is at 0.x, so "1.0.0 and up" is how
  the board tells a family build from an upstream one. The first builds were labelled `0.7.4-local.N`; that
  form is still parsed everywhere and sorts below every 1.x version. `CLI_VERSION` / `HOOK_CLIENT_VERSION` /
  `SERVER_VERSION` stay at the upstream base (0.7.4): they drive upstream-compatible checks only.
- **Account evidence** (1.0.7, `packages/cli/src/account-evidence.mjs`): the owner's detailed report (`agy-family
  diagnose <name> --request`) has an `account` section: which sign-in records exist on the device and how old
  they are, whether each matches the bound account, what the client remembered from the status line, whether the
  status-line tap is installed, why the client's own quota check would not run (e.g. `no-cli-login`), what the
  CLI's log says about the latest sign-in, and a timeline of account-state changes (`account-events.json`, kept
  with every sync). No addresses, hashes or paths. This exists so that an account problem on a member's device
  (the macOS CLI in particular) can be diagnosed without asking the member to check anything.
  Background, from a member's macOS report (agy 1.5.30, CLI only): there is no token file and the fixed keychain
  entry `gemini`/`antigravity` is gone (and may hold a stale, different account), so on macOS the only live source
  for the CLI's account is its status line. Do not read that keychain entry for account detection.
- **Desktop App and IDE each by their own account** (1.0.18): both report as `desktop`, and until 1.0.17 the account of the
  open Desktop App decided for both. An IDE on the family's account next to a Desktop App on the member's own went unrecorded
  (tpry344's Windows PC, 12-21 and 12-22), and the other way round personal IDE use was charged. The scan now says which
  steps came out of `~/.gemini/antigravity-ide` (`ideEntries`), `applyAccountAttributionFilter` judges each app by its own
  sign-in (`usageByApp`) and sends one bucket as before: no new source, nothing new in the payload. The ledger keeps the IDE
  apart (`hour|ide|model`) from `appsFromMs` on, the hour after the update; earlier hours stay one, so nothing already sent
  changes and what went missing before is not made up for. While the IDE was used on the family's account within a day, the
  device counts as on it. The IDE's account comes from its own server or its last turn where they say it, else from
  its stored record (`diag.acct.ideBy` = live / record, shown to the owner under 设备状态): that record followed a new sign-in on
  a member's PC, but whether it follows every way of switching is not known. Not told apart: the 1.x fork, which shares the Desktop App's folder, and an IDE whose sign-in cannot
  be read (goes by the Desktop App, as before). 1.0.17 was never promoted; 1.0.18 carries all of it (stable 2026-12-22 22:43, replaced by 1.0.19
  the same night).
- **A model's name learnt by an update** (`packages/core/src/relabel.mjs`, 1.0.19): what the client remembers goes by model name
  (scan cache, ledger, sent fingerprints), and an unknown model is `Model #1557`. 1.0.17/1.0.18 knew Gemini Helium by name but
  left all of that under the number: lastboor's first sync on 1.0.18 sent five hours of 12-19 that the ledger held as usage on
  their own account (423 steps, removed by hand the same night, with the false `bucket.rollback`), and any hour of a
  conversation read again looked shrunk. Now all three are renamed first. The board leaves out Helium of hours before
  2026-12-22 23:00 from those two builds (`relabelled.mjs`). **Adding a model to `MODEL_ENUM_MAP` needs nothing more than that,
  but test an update over a home written by the version before, not only a fresh one.**
- **Status line** (1.0.7): the account in a status-line payload is remembered even when the payload has no quota
  figures; and our own tap is recognised on Windows (its path is base64 inside the command), so it is no longer
  chained to itself and is re-pointed at the self-updating install.
- **Version tag on the board** (`ui/script-devices.mjs`, rules in `packages/core/src/device-health.mjs`): the board
  is public, so the tag says only whether a device is behind — never why (owner's request, 2026-12-14). The tag next to
  the name speaks for the device used last (the one the device row shows): grey `v1.0.8` when current, yellow
  `v1.0.7 · 待更新` when behind, red for the upstream client. Other devices that need something are named in the device
  row, e.g. `#0ae1 待更新` / `#0ae1 是原版 · 需换新版` (owner, 2026-12-16: a spare machine left behind made the old
  `v1.0.13 · 1/2 台未更新` read as if the member were behind). Idle devices (a week unseen) are left out. The reasons
  (auto-update switched off → 需手动更新, stuck N days since the release, update errors) appear only under
  家庭组管理 → 设备状态, from the self-check the public board is not given. `clientBuilds.stableSince` is when the
  board first saw the current stable build.
- **Weekly pool tanks** (`renderPoolTanks` in `ui/script-board.mjs`, owner 2026-12-17): in subscription mode the strip
  above the member table is a bar for the weekly Gemini pool instead of the $ split (Gemini only, owner 2026-12-17:
  the Claude pool stays in each member's row; `POOL_TANK_KEYS` lists the pools drawn). The whole bar is that
  pool's week; each member's segment is their `memberPoolPct`, coloured red past their share within that one
  segment, labelled `lastboor 44.3% · 超出 19.3%` (lock icon when that pool is auto-locked; a separate red segment read as
  44.3% plus another 19.3%), usage the master's reading has but nobody reported is grey `没人上报`, and the empty
  rest is the reading's remaining. Always the current weekly cycle, whatever the period filter. The $ ribbon priced
  both pools together, so the Claude pool hardly showed (about $20 of $1000 while 60% of it was used). Without a
  pool reading, or outside subscription mode, the $ ribbon is still drawn.
- **No "待核对" shares** (`evaluatePool` in `stats/quota-reconcile.mjs`, owner 2026-12-18: "待核对到底是要干什么？有就有没有就没有"):
  when a pool went down but nobody reported any usage of it this cycle, every member's share of it is what they
  reported (0%, plus usage after the reading), status ok/warn/over as usual, `provisional` only while devices are still
  catching up (reason `coverage`), and the pool gives `unreportedPct`. It used to be `pending` with no figure, which
  hid the member's bars (a new board's first member) and showed 个人份额待核对. The public "家庭额度待核对" banner
  is gone too; unreported quota is checked in the owner's 额度核对. (Client-side `/family` text and webhook alerts
  still use the window-level `pending` wording; changing those needs a client release.)
- **The page members land on** (`ui/script-home.mjs`, `ui/styles-home.mjs`, 2026-12-22, third layout that day). On top what is
  left for everyone (both weekly pools, who used what). Below, from 1200px up, two columns: **every member in a row** on the
  left (week's Gemini and Claude against the share, tokens, reference cost, main model, last seen, account, version), totals,
  each day, 24 hours and models on the right. A click anywhere on a row, or on its 详情 button, puts that member's full
  details in the right column (`#homeMember`); on smaller screens they open right below the row. Either way they have two
  halves, 用量和设备 and 怎么算的 (`loadMemberDetail` fills one `#detail-cell-<id>`, which is moved, not rendered again).
  Whose figures the right column shows is said three times over, because the owner could not tell the family's from one
  member's: the switch above it (`#homeView`: 全车 or a member), a frame and header in that member's colour, and the row itself in
  that colour with 正在看 on its button. A tinted row means only that; one's own row carries just the tag 你.
  Two complaints of the owner's to keep to: "还不如直接就展示全部人的…查看详情藏得那么深" (no folds around members or their details) and
  "内容太长，很多时候要鼠标滚动长" (2000x993 and 1366x768 show all of it without scrolling, details open or not; a phone went from
  2927 to about 1500px). In short windows and on small screens the charts take turns (`#homeParts`) instead of stacking.
  Who "I" am comes from the signed-in session, else from one tap, kept in `agf_me_id`; that row comes first (the owner stays
  last) and carries `homeVerdict` (can I go on, until when) and 自检. In `#app`, `.only-sub` / `.only-classic` choose between
  this and the upstream cards and table, which boards without a quota reading or without members still get (`homeOn`).
  **The page itself scrolls.** Upstream pinned it to one screen from 1040x760 up (`overflow: hidden`), which cut off everything
  below on large windows only; a test forbids it. Check layouts at 2000x993, 1366x768 and on a phone, not only in the small preview.
  本周期 is this week's quota cycle in the details as on the board (the details used to take the calendar month), and each
  day's percent comes from the quota readings in both places.
  `self-check.mjs`: guard, account and update state of a device go only to the member signed in with `/family open` and to
  the owner (`selfChecks` in `/api/board`); visitors get what the board always showed, no longer who was seen on another
  account (`withoutSuspects`). No `text-overflow: ellipsis` anywhere (a test checks).
- **Weekly pools split by time** (`stats/quota-timeline.mjs`, since the cycles of 12-18/12-19): each stretch between two
  readings is charged to whoever used the pool in it, by their usage then (an hourly bucket counts by the part of its hour
  inside); a stretch with no usage takes the hour before it and the 15 minutes after it, else nobody (`unreportedPct`).
  What members no longer on the board used is `departedPct`, billed to nobody else. A board starts at
  `SPLIT_BY_TIME_FROM_MS` or its own setting `splitByTimeFromMs`. **The owner wants shown figures to change only at a weekly
  reset** ("车友会疑惑").
  - Google's figure goes up too: it dips while requests run and comes back. From 12-19 to 12-22 the server's own readings
    rose 19 points in all while the pool lost 27. The first version worked on the list of lows and went back to the old
    split whenever the figure stood more than 2 points above the low: six switches in three days, idle members moved 5.6
    points in all. That fallback is gone (lows are scaled to the figure).
  - From `SETTLED_FROM_MS` (board two 12-25 20:00, board one 12-26 15:00) the split reads the server's own series in
    `quota_reading_log` (device `owner-console`; archived on boards without an owner too) as **settled**: at any moment the
    pool held the highest figure seen from then on. Replayed over those three days, idle members did not move at all. From
    then on members' readings count only when the server has none for 35 minutes (`SERVER_READING_FRESH_MS`).
  - **Weights** (`stats/quota-weights.mjs`, setting `quotaWeights`), same start: Carbon 3x. Both boards, two weeks: 12-hour
    windows fit with R² 0.92 at 3x against 0.72 at 1x; upstream has 3x too (v0.7.22). Neon, Hydrogen, Helium and Claude 1x.
    Only shares are weighted; dollars stay list price.
  - **Usage not in the figure yet** (`stats/quota-marks.mjs`), same start: a mark of everyone's usage with every server
    reading; what grew in the last half hour and has not come off the figure counts at once.
- **Google fills a pool up early** (`stats/quota-refills.mjs`, 2026-12-25): that morning both families' Gemini week went back to
  full (35.8% → 99.6% at 08:09, 32.4% → 100% at 07:42) with the reset times unchanged. The code took a week to be "reset time
  minus seven days" in eight places and a figure within it to only go down. Owner: "一切适配…用量也是". Now the start of a
  weekly cycle comes from `cycleStartAt` / `cycleStartHour` only: the refill if there was one, else a week before the reset.
  Its end stays Google's reset time. A refill is a rise of 8+ points to 90%+ between two readings of the server with the same
  reset time, which the next reading confirms (creeping back was 2.5 points at most). Shares, dollars, 本周期, marks, model
  weights, unclaimed drops and the daily reconciliation all count from it; the page says so under the pool.
  - Before the fix three members were recorded as forging quota (`quota.outlier`): clients up to 1.0.19 keep the lowest
    figure of a reset window, so they went on reporting the old one. Such a figure is ignored now (`isFromBeforeRefill`).
  - The daily reconciliation had turned 12-21 to 12-24 into "lost 0". Recomputed: 15.4 / 9.4 / 13.0 / 15.3 lost against 15.2 /
    7.8 / 13.4 / 16.1 expected, board two 12-24 16.9 against 16.7.
- **No false "绕过锁定"** (`lock-told.mjs`, 2026-12-22): usage counts as a bypass only ten minutes after the client was first
  told of the lock and has synced since. Upstream's dollars-per-percent alarms are off (setting `upstreamUsageAlarms`).
- **Hours under an account override** are acknowledged, though never counted: refused, they kept lastboor's sync from ever
  completing and his recount open (12-19 → 12-22), which also kept the shrunken-usage alarms off.
- **Pace line in the member panel** (本周额度 cards, `memberPoolCard` in `ui/script-board.mjs`, owner 2026-12-17): the
  projection to the reset uses the last three days (today included, from `daily7d` per-pool $ × `ratePctPerUsd`), not
  the average since the week began; until the week is three days old the week so far is the window. Nothing used in
  those days → `最近 3 天几乎没用，照这样会停在约 X%`; over the share → `可能超出份额`. (The week average told lastboor,
  who used everything in the first three days and then stopped, that he was heading to 28.4%.)
- **Seat transfer** (车位转让, `packages/server-core/src/seat-transfer.mjs`, owner 2026-12-18): a member leaves mid-week and a
  friend takes the seat with another Gmail and other computers. 家庭组管理 → 成员 → 转让车位 (name, Gmail) →
  `POST /api/admin/members/:id/transfer`: the friend is a new member (own invite, Gmail check, devices, history; usage
  from now, earlier hours to the pre-join archive) with the seat's share and limits; the one leaving gets `active = 0`,
  `left_at`, `successor_id` and keeps their history (no longer on the board, no longer one of the six seats, cannot be
  switched back on). For the weekly split the departed member's hours are credited to the seat's holder
  (`carryBucketsToSeatHolders`, device dropped so their machines do not hold back the coverage check), so the week
  stays with the seat and is not spread over everyone; `subscriptionUsage.*.inherited` = { pct, from } and
  `seatFrom` drive the owner's board (接替 tag, lighter part of the Gemini tank, 其中 X（已下车）用掉 Y% in the panel);
  anyone else gets the same figures with both fields removed (`hideSeatHandOver`, owner 2026-12-18: others need not
  know, the board should look as before). For
  24 h (`SEAT_SYNC_GRACE_MS`) the old token may still sync from its known devices, hours up to the hand-over only;
  then 401. `/api/member/status` tells a departed client it is unlocked. Period totals (KPIs, 已上报用量占比) list
  current members only, so the departed member's usage is not in them. Until the friend's client syncs, the pool
  waits for them like for any new member. The owner swaps the Gmail accounts in the Google family group by hand.
  The unclaimed-drop audit (额度核对) keeps a departed member (marked 已下车) for stretches that began before they left,
  so what they used still claims the drops it caused (2026-12-18: wyf6492's hours had turned two drops "unclaimed").
- **Device IP history** (`packages/server-core/src/device-ips.mjs`, table `device_ip_history`): every address a
  device synced from, with first/last seen and sync count (kept 400 days), listed under 家庭组管理 → 设备状态 for the
  owner only (`/api/admin/overview` → `devices[].ipHistory`); never on the public board.
- **New model ids** (2026-12-19, Gemini Helium = `MODEL_PLACEHOLDER_M556`–`M559`, released 12-18): an id missing from
  `MODEL_ENUM_MAP` arrives as `Model #NNNN`, gets a guessed price and counts in no weekly pool. To map one, read
  Antigravity's own configs: `GetCascadeModelConfigData` on a live local hub (`~/.gemini/antigravity/daemon/hub_*.json`,
  same call shape as `readEmailFromDesktopHub`) lists every label with its placeholder; `agy models` lists the labels
  only. The board renames on read (`normalizeModelName`), and on ingest a report of an hour replaces rows stored under
  an older name of the same model (`aliasMap` in `routes/sync.mjs`), so no hour counts twice.
- **Owner immunity**: the owner (role `manager`) is never judged against a share (`isQuotaImmune`), and is
  always listed last on the board (member table in every sort, share legend, the notices' name picker).
- **Side Question copies** (1.0.14, `dedupeNativeCopies` in `packages/core/src/scanner.mjs`): opening a Side
  Question (侧边提问) makes Antigravity copy the whole parent conversation database into a new one and add its own
  turn, so a client counting every desktop/CLI database in full billed the parent's history again for every Side
  Question (reproduced 2026-12-16: 214 of 215 steps byte-identical). Steps (metadata digest + repeat ordinal) are now
  billed once, by the oldest file (birth time) that holds them. The self-check reports how many were left out (`dup`).
- **Counting revisions** (`COUNTING_REV` in `packages/core/src/sync.mjs`, `packages/server-core/src/counting.mjs`):
  stored buckets only grow, so a client that fixes its own counting cannot bring inflated totals down by itself. A
  client that synced under the old counting sends one full upload with `recount: true`; for that sync the board
  takes the reported totals as they are (no rollback/odometer alarm), only for the released build (code fingerprint)
  and once per device, records the reduction in `device_counting` and an info event `counting.recount`, and
  answers `countingRev`; the client then stores `counting-rev.json` and goes back to deltas. Fresh installs are
  marked done after their first sync. Bump both revisions together the next time counting changes.
  The recount also corrects the account ledger once (`dupCorrectedRev`): a copy that appeared while the device was
  on another account had been recorded as excluded non-family usage; without taking it back out, the recount would
  undercount those hours by the copy (seen live on the canary machine with 1.0.14, fixed in 1.0.15). A recount the
  board cannot vouch for yet (build fingerprint not learned right after a publish) stays open and is retried.
- **T3 Code** (1.0.16, 2026-12-18/19; checked on this PC with T3 Code 0.1.16 / agy 1.6.0 and a member's real use):
  T3 Code (pingdotgg/t3code) runs the official Antigravity ACP agent with its own app-data and config folder per sign-in
  (`~/.t3/{userdata,dev}/providers/antigravity/<64 hex>/`, or under `T3CODE_HOME`). Usage there was already counted
  (source `t3code`, token-verified per folder). Three fixes:
  - **Guard hook**: that agent reads `hooks.json` from its own `config/`, not `~/.gemini/config` (T3 links our skill in but
    not the hooks), so the guard never ran in T3. `syncHostedHookConfigs` (`packages/cli/src/hook.mjs`,
    `t3-agent-dirs.mjs`) mirrors our entry into every such folder on install, update and every background sync, and
    removes it with ours; other hooks and unreadable files are left alone. Self-check `t3: { dirs, hooked }`, shown
    under 设备状态.
  - **Account in T3**: the hook payload has no e-mail but its `transcriptPath` lies in that folder
    (`hostedAppDataDirFromPayload`); the guard reads that folder's sign-in (`inspectHostedRootAuth`) instead of the
    machine's desktop/CLI account (a member's native CLI was on another account, so a lock would have let him through).
  - **Forks billed twice** (upstream #26): a fork copies its parent's whole database. `reconcileHostedSource` in
    `scanner.mjs` (ported from upstream, Orca/T3/ACP, `SCAN_CACHE_VERSION` 7) bills each step once. Measured on a real
    T3 fork: 1.0.15 counted 5 steps / 67,258 tokens, the fix 3 / 41,070. Counting revision 2 (`COUNTING_REV`,
    `SERVER_COUNTING_REV`) lets every device recount once; the Side Question ledger correction stays a revision-1 matter
    (`NATIVE_COPY_REV`) so a device already on 1 does not subtract it again.
- **Client 1.0.17** (2026-12-22, from a review of the whole client):
  - Members' devices no longer read the quota at all; the server reader does (a manager's `master.json` reading still uses
    agy, after the usage upload). Payloads carry no masked address and no plan name; unbound devices send no hash or figures.
    Status-line figures still go along, for when the server reader is down.
  - A conversation database, or single step, that keeps failing is left out after 3 tries over a minute (30 minutes if it
    keeps changing) instead of stopping every sync; it counts again once it reads. `diag.badDbs` is the number, tries are in
    `scan-failures.json`.
  - The guard goes by `strictBySource` (desktop / ide / cli, no fallback between apps). Billing still uses `bySource`: the IDE
    and the Desktop App share one ledger (changed in 1.0.18, above).
  - After each turn the worker saves the account ledger before waiting (`usage-checkpoint.mjs`), so the turn before an account
    switch is counted right; family usage from before a switch is sent as "verified", followed by an empty "mismatch" sync.
  - Between-sync steps count from the last full upload (`pool-steps.mjs`), not from a probe. A state file in use on Windows no
    longer lets a locked prompt through (`atomic-file.mjs`). Hooks load in half the time (the board server is imported only by
    `serve`). The worker keeps our hook entry current (`hook-upkeep.mjs`); entries switched off or altered are left alone.
- **Client 1.0.20** (2026-12-25, the client half of that day's review):
  - **Signed releases** (`packages/cli/src/release-keys.mjs`): the client installs only a manifest signed with one of two pinned
    Ed25519 keys; before, whoever had the server, the GitHub account or the domain could have run code on every member's
    computer. `main` signs and is on the owner's PC (`~/.config/agy-family-release/signing-key.pem`), `spare` is on its other disk
    (`D:/workEnvironment/agy-family-release-spare/`). With both lost, members have to reinstall by hand. A refused update shows
    up as `updErr` in the self-check. The very first install through npm is not covered.
  - **Deleted conversations stay counted** (`deletedConversations` in `scanner.mjs`): their steps are kept in the scan cache for 35
    days (at most 20,000), minus those another conversation holds. Odometer and session marks are about what is on disk, so
    the board still sees a deletion. Another member joining on the same computer does not inherit them.
  - **The account ledger outlives leave, rejoin and uninstall**: it says which part of each hour was the member's own account.
    Deleted, the next first sync billed them for a month of it. Dropped only for another family account.
  - **Launcher**: with `current.json` lost or damaged it takes the newest build on disk and the worker writes the file anew. A new
    build has to start through its own launcher and answer a hook before it is used. State that must not be lost is flushed.
  - **Minimum version**: the hook compared the upstream base (0.7.4) with it, so any 1.x minimum would have stopped every
    member. Fixed; the console refuses 1.0.0 to 1.0.19, which older clients would still get wrong.
  - **Status line on Windows** answered with the help text (`node -e` has no script name in argv). Old settings heal by
    themselves. Settings that cannot be parsed are left alone instead of replaced.
  - A dry run writes nothing; a self-check counts as sent only once the board has it.
- **Quota only through the official agy** (1.0.16; members' clients not at all since 1.0.17): the client used to read the quota on every sync by calling Google's
  internal Cloud Code endpoints (`v1internal:retrieveUserQuotaSummary` …) with the local Antigravity sign-in and the
  bundled OAuth client — using Antigravity's credentials in third-party software, the same calls T3 Code had to remove;
  a member's own AI flagged it (2026-12-18). Upstream dropped it in 0.7.13. Now `buildSyncPayload` only reaches
  `cloud-quota.mjs` with an injected transport (tests); the CLI and the background sync use `probeLiveQuotaViaAgyCli`
  (official agy, no prompt) and the status line. Members' devices therefore read far less often; the families' readings
  come from the server reader below.
- **Server quota reader** (`scripts/server-quota-reader.mjs`, on bero since 2026-12-19, owner's idea): each family's
  master account (which nobody uses for Antigravity) is signed in once to the official agy on the board's server; every
  10 minutes `agy usage --json` (no prompt, 0 tokens) is relayed to that board as the master reading
  (`POST /api/admin/master-quota`, source `server-agy`, the e-mail hash checked against the board's manager). No Google
  credential passes through our code. Setup: system user `agyquota`, agy in `/var/lib/agy-quota/bin`, one HOME per family
  (`/var/lib/agy-quota/{one,two}`), env `/etc/agy-quota/{one,two}.env`, units `agy-quota-reader@{one,two}.timer`.
  agy goes out through `agy-quota-proxy` (Xray, 127.0.0.1:1091, the owner's Japan Shadowsocks node, config
  `/etc/xray/agy-quota-proxy.json`, never in git): the server is in Germany, the families use it from Japan. To sign a
  master in again: `runuser -u agyquota -- env HOME=/var/lib/agy-quota/<one|two> HTTPS_PROXY=http://127.0.0.1:1091
  /var/lib/agy-quota/bin/agy login --no-browser` (the owner opens the URL and pastes the code).
- **OAuth client**: not in git. Release tarballs bundle it from the git-ignored
  `packages/core/src/oauth-client.json`.

## Where the board runs

Since 2026-12-13 the family board is **self-hosted**: `packages/server-node` (Node 22 + built-in SQLite) runs as
the systemd unit `agy-family` on the owner's server, behind nginx, and the domain stays on Cloudflare's proxy
(orange cloud) so members reach it exactly as before and the server's address stays private. It moved off
Cloudflare Workers because the Worker kept answering "Worker threw exception". The database was copied from D1
(row counts checked table by table); the Worker is kept dormant (no domain, no cron, no workers.dev URL) and
`wrangler.jsonc` keeps it that way if Workers Builds redeploys it.

- Deploy a server change: push `main`, then run `agy-family-deploy` on the server (pulls `main`, restarts the
  unit, checks `/health`). **Pushing alone no longer updates the board.**
- Logs: `journalctl -u agy-family` (unexpected request errors are logged with method and path only).
- Data: `/var/lib/agy-family/agy-family.db`, backed up daily (14 kept) by `agy-family-backup.timer`.

Plain http is answered with a 308 to https: `$agyfam_plain` (`/etc/nginx/conf.d/agy-family-https.conf`) in both
`snippets/agy-family*-common.conf`; it goes by Cloudflare's X-Forwarded-Proto, so it also holds should Cloudflare ever fetch over
port 80. The access log says port and proto. Copies from before: `/root/agy-nginx-bak`.

## Install command for members

```sh
npm i -g --allow-remote=all https://<board>/dl/agy-family.tgz
agy-family join "agyfam://join?d=..."     # only for members who have not joined yet
```

Existing members only need the first line; their next Antigravity turn migrates them.

`--allow-remote=all` is required on npm 12 and later, which refuse to install from a URL by default
(`EALLOWREMOTE`); npm 10 and 11 accept the flag (older 11.x print an "unknown config" warning). Self-updates
do not go through npm, so only this first install needs it.

## Queued for the next client build

(Nothing queued.)

Client changes that are agreed but wait for the next release (releases are rare and complete, so they are
batched here instead of shipped one by one). Work through this list before bumping the version, and empty it
in the release commit.


## Releasing a client build

0. Do everything listed under "Queued for the next client build" above.
1. Bump `FAMILY_VERSION` in `packages/core/src/local-build.mjs` and `version` in `package.json` to the same number.
2. Run the tests: `node --test --test-force-exit --test-timeout=60000 test/*.test.mjs` (in four parallel groups it takes
   half a minute). All of them pass on Windows too since 1.0.20; a failure is a failure.
3. Commit and push `main`, then deploy the board (`agy-family-deploy` on the server, see above).
4. `node scripts/release-local.mjs --publish` — wants a clean, pushed tree, builds and signs `dist/`, lets the really released
   older versions work in throwaway homes and update to the new one (`scripts/upgrade-check.mjs`; add the version members are
   on now to its list), and publishes to the **canary** channel. `--check-upgrades` does all but the publishing.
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
