// Read-only OS credential reader for the Antigravity desktop / CLI Google OAuth entry
// (`gemini` / `antigravity`, stored as `LegacyGeneric:target=gemini:antigravity` on Windows).
// Secrets stay strictly in-memory on the local machine — never logged, persisted, or uploaded.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const KEYRING_SERVICE = 'gemini';
export const KEYRING_ACCOUNT = 'antigravity';
export const WINDOWS_CREDENTIAL_TARGET = 'gemini:antigravity';

function getEnvValueCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (env[name] !== undefined) return String(env[name] || '');
  const lower = name.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) return String(env[k] || '');
  }
  return '';
}

export function resolvePowerShellBinary({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return null;
  const systemRoot = getEnvValueCaseInsensitive(env, 'SystemRoot') || 'C:\\Windows';
  const pathDirs = getEnvValueCaseInsensitive(env, 'PATH')
    .split(';')
    .filter(Boolean);
  const candidates = [
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ...pathDirs.map((d) => join(d, 'powershell.exe')),
    ...pathDirs.map((d) => join(d, 'pwsh.exe')),
  ];
  const seen = new Set();
  for (const fp of candidates) {
    const key = fp.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (fp && existsSync(fp)) return fp;
  }
  return null;
}

// PowerShell P/Invoke that reads the generic Windows Credential Manager blob and writes it to stdout as UTF-8.
export const WIN_CRED_READ_PS1 = [
  '$ErrorActionPreference = "SilentlyContinue"',
  'Add-Type -TypeDefinition @"',
  'using System;using System.Runtime.InteropServices;using System.Text;',
  'public static class AgyFamCred{',
  ' [StructLayout(LayoutKind.Sequential)] public struct CREDENTIAL{public uint Flags;public uint Type;public IntPtr TargetName;public IntPtr Comment;public long LastWritten;public uint CredentialBlobSize;public IntPtr CredentialBlob;public uint Persist;public uint AttributeCount;public IntPtr Attributes;public IntPtr TargetAlias;public IntPtr UserName;}',
  ' [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] public static extern bool CredReadW(string t,uint y,uint f,out IntPtr c);',
  ' [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr c);',
  ' public static string Read(string t){IntPtr p;if(!CredReadW(t,1,0,out p))return "";try{var c=(CREDENTIAL)Marshal.PtrToStructure(p,typeof(CREDENTIAL));if(c.CredentialBlob==IntPtr.Zero||c.CredentialBlobSize==0)return "";byte[] b=new byte[c.CredentialBlobSize];Marshal.Copy(c.CredentialBlob,b,0,(int)c.CredentialBlobSize);return Encoding.UTF8.GetString(b);}finally{CredFree(p);}}',
  '}',
  '"@',
  `[Console]::Out.Write([AgyFamCred]::Read("${WINDOWS_CREDENTIAL_TARGET}"))`,
].join('\n');

export function decodeCredentialJson(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('go-keyring-base64:')) {
    try {
      text = Buffer.from(text.slice('go-keyring-base64:'.length), 'base64').toString('utf8').trim();
    } catch {
      return null;
    }
  } else if (text.startsWith('go-keyring-encoded:')) {
    const hex = text.slice('go-keyring-encoded:'.length);
    if (!/^(?:[\da-f]{2})+$/i.test(hex)) return null;
    try {
      text = Buffer.from(hex, 'hex').toString('utf8').trim();
    } catch {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read the Antigravity client's Google credential directly from the OS credential store.
 * Returns the raw secret string (JSON, possibly `go-keyring-base64:` or `go-keyring-encoded:` prefixed),
 * or '' when unavailable. Never pops a window on Windows (`windowsHide: true`).
 */
export function readAntigravitySystemCredentialSecret({
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
} = {}) {
  const run = (bin, args) =>
    String(
      execFileSyncFn(bin, args, {
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: platform === 'win32',
      }) || '',
    ).trim();
  try {
    if (platform === 'darwin') {
      return run('/usr/bin/security', ['find-generic-password', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w']);
    }
    if (platform === 'linux') {
      const bin = existsSync('/usr/bin/secret-tool') ? '/usr/bin/secret-tool' : 'secret-tool';
      return run(bin, ['lookup', 'service', KEYRING_SERVICE, 'username', KEYRING_ACCOUNT]);
    }
    if (platform === 'win32') {
      const ps = resolvePowerShellBinary({ env, platform });
      if (!ps) return '';
      return run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_CRED_READ_PS1]);
    }
  } catch {
    return '';
  }
  return '';
}
