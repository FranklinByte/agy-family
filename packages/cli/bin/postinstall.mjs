#!/usr/bin/env node
// Runs once after `npm i -g --allow-remote=all <board>/dl/agy-family.tgz`, so that one command is the whole switch-over for a
// member who already joined with an older client: this build moves itself into the self-managed install,
// re-points the Antigravity hooks at it, and reports in to the board — without waiting for their next turn.
//
// It can only ever help: any problem is swallowed and the install still succeeds, in which case the same steps
// happen by themselves on the member's next turn in Antigravity.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

try {
  const isGlobalInstall = process.env.npm_config_global === 'true';
  // Under sudo the files would end up owned by root and later self-updates (run as the member) would fail.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isGlobalInstall && !isRoot && !process.env.SUDO_UID && process.env.AGY_FAMILY_SKIP_POSTINSTALL !== '1') {
    const joined = existsSync(join(homedir(), '.config', 'agy-family', 'client.json'));
    if (!joined) {
      console.log('agy-family 已安装。下一步：agy-family join "<车主给你的邀请码>"');
    } else {
      const launcher = join(dirname(fileURLToPath(import.meta.url)), 'launch.mjs');
      const res = spawnSync(process.execPath, [launcher, 'sync'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
        windowsHide: true,
      });
      console.log(
        res.status === 0
          ? 'agy-family 已切换到家庭组自己的版本并完成同步，之后会自动更新，无需再手动安装。'
          : 'agy-family 已安装，下次使用反重力时会自动完成切换。',
      );
    }
  }
} catch {
  // Never fail an install because of this convenience step.
}
process.exit(0);
