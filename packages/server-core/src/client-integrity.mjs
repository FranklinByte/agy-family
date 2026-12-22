// Is a member's client the released one, and are its Antigravity hooks in place? (family branch)
//
// Each self-check carries the fingerprint of the installed client code, whether the launcher the hooks call is
// that build's own, whether the hooks are on and where they point. A mismatch is recorded as evidence (an integrity
// event the owner sees, plus an alert) rather than acted on: a member can edit their own machine, and what matters is
// that it shows. Compared only when the board knows the release's fingerprint (from its manifest, 1.0.13 on).

import { isReleaseCode, knownClientCodeFp } from './client-download.mjs';
import { randomId } from './crypto.mjs';
import { sendDedupedAlert } from './webhooks.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sets `diag.codeOk` (true / false, or removed when the release is unknown). Returns what looks wrong. */
export async function checkClientIntegrity(db, diag) {
  const findings = [];
  if (!diag) return findings;
  delete diag.codeOk;
  if (diag.code) {
    const known = await knownClientCodeFp(db, diag.build);
    if (known) {
      diag.codeOk = isReleaseCode(known, diag.code);
      if (!diag.codeOk) findings.push({ kind: 'client.modified', what: 'code', expected: known });
    }
  }
  if (diag.launcher === false) findings.push({ kind: 'client.modified', what: 'launcher' });
  if (diag.hook === false) findings.push({ kind: 'hook.off', what: 'disabled' });
  else if (diag.hooks && (diag.hooks.pre === 'other' || diag.hooks.pre === 'missing')) {
    findings.push({ kind: 'hook.off', what: diag.hooks.pre === 'missing' ? 'pre-missing' : 'pre-other' });
  }
  return findings;
}

function summaryOf(member, deviceId, diag, f) {
  const who = `${member.name} 的设备 #${String(deviceId).slice(-4)}（v${diag.build}）`;
  if (f.kind === 'client.modified' && f.what === 'code') {
    return `${who}上的客户端代码与该版本的发布包不一致（指纹 ${diag.code}，发布版 ${f.expected}），客户端可能被修改过，额度拦截与上报都不再可信。`;
  }
  if (f.kind === 'client.modified') {
    return `${who}上反重力钩子调用的启动器与安装的版本不一致，可能被替换过，额度拦截与上报都不再可信。`;
  }
  if (f.what === 'disabled') return `${who}关闭了家庭组的反重力钩子：额度拦截失效，用量也不会自动上报。`;
  if (f.what === 'pre-missing') return `${who}删除了家庭组钩子里“模型调用前检查”这一项：额度拦截失效。`;
  return `${who}的家庭组钩子被指向了其他程序：额度拦截与上报都不再可信。`;
}

/** Record each finding once a day per device and kind, and alert the owner. Never throws. */
export async function recordClientIntegrity(db, { member, deviceId, diag, findings, settings, now = Date.now(), fetchFn }) {
  for (const f of findings || []) {
    try {
      const recent = await db.get(
        'SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = ? AND detected_at >= ? LIMIT 1',
        [member.id, deviceId, f.kind, now - DAY_MS],
      );
      if (recent) continue;
      const summary = summaryOf(member, deviceId, diag, f).slice(0, 400);
      await db.run(
        'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [randomId('int'), member.id, member.name, deviceId, f.kind, 'high', summary, now],
      );
      await sendDedupedAlert({
        db,
        alertKey: `integrity:${f.kind}:${member.id}:${deviceId}:${Math.floor(now / DAY_MS)}`,
        kind: f.kind === 'client.modified' ? 'integrity.client_modified' : 'integrity.hook_off',
        title: f.kind === 'client.modified' ? `[${settings?.boardTitle || ''}] 成员客户端与发布版本不一致` : `[${settings?.boardTitle || ''}] 成员关闭或改动了反重力钩子`,
        message: summary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId, what: f.what },
        now,
        fetchFn,
      });
    } catch {
      // Evidence is best effort; a sync must not fail over it.
    }
  }
}
