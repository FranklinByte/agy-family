// Cross-platform system browser launcher with strict URL validation.
// Uses synchronous `spawnSync` so short-lived PreInvocation hooks wait for the OS shell
// to hand off the URL before exiting (avoiding Windows Job Object process-tree teardown
// that kills slow async PowerShell children mid-startup).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { resolvePowerShellBinary } from '../../core/src/index.mjs';

export function validateBrowserUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || /[\x00-\x1f\x7f\s"`'<>|^&]/.test(s)) {
    throw new Error('Refusing to open unsafe or malformed URL in system browser.');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('Refusing to open invalid URL in system browser.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing to open non-HTTP(S) URL scheme in browser: ${parsed.protocol}`);
  }
  return parsed.toString();
}

function succeeded(res) {
  return Boolean(res && !res.error && !res.signal && res.status === 0);
}

export function openUrlInSystemBrowser(
  targetUrl,
  {
    platform = process.platform,
    env = process.env,
    spawnSyncFn = spawnSync,
    resolvePowerShell = resolvePowerShellBinary,
  } = {},
) {
  const safeUrl = validateBrowserUrl(targetUrl);
  try {
    if (platform === 'darwin') {
      const res = spawnSyncFn('/usr/bin/open', [safeUrl], {
        stdio: 'ignore',
        timeout: 5000,
      });
      return succeeded(res);
    }
    if (platform === 'win32') {
      const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
      // 1. Primary: native Win32 ShellExecute via rundll32 (~40ms, zero .NET startup,
      //    no cmd.exe metacharacter parsing, safe because validateBrowserUrl strictly
      //    restricts to http(s) URLs).
      const rundllRes = spawnSyncFn(
        join(sysRoot, 'System32', 'rundll32.exe'),
        ['url.dll,FileProtocolHandler', safeUrl],
        {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000,
        },
      );
      if (succeeded(rundllRes)) return true;

      // 2. Fallback: synchronous PowerShell Start-Process reading URL from env var.
      const ps = resolvePowerShell({ env, platform });
      if (ps) {
        const psRes = spawnSyncFn(
          ps,
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            'Start-Process -FilePath $env:AGY_FAMILY_OPEN_URL',
          ],
          {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 8000,
            env: { ...env, AGY_FAMILY_OPEN_URL: safeUrl },
          },
        );
        if (succeeded(psRes)) return true;
      }

      // 3. Final fallback: cmd.exe `start` (safe because validateBrowserUrl rejects & | ^ < > " ' whitespace).
      const cmdRes = spawnSyncFn(
        join(sysRoot, 'System32', 'cmd.exe'),
        ['/d', '/s', '/c', 'start', '', safeUrl],
        {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000,
        },
      );
      return succeeded(cmdRes);
    }
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return false;
    }
    const res = spawnSyncFn('xdg-open', [safeUrl], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return succeeded(res);
  } catch {
    return false;
  }
}
