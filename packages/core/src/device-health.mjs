// One member device → what, if anything, needs attention (family branch).
//
// Used by the board page (its source is inlined into the page script) and by tests, so the function must stay
// self-contained: no imports and no references to anything outside its own body.
//
// device: { version, lastSeenAt, diag?, accountStatus?, autoUpdateOff? }   (diag = the device self-check, admin views only;
//           autoUpdateOff = the same fact as diag.autoUpdate === false; the public board is given neither)
// opts:   { stableLabel?, stableSince?, now?, lang? }   (stableLabel = newest stable build, e.g. 1.0.3; stableSince = when
//           the board first saw it)
//
// Returns { state, family, behind, idle, issues: [{ level: 'bad' | 'warn' | 'note', text }] } plus, only when they apply,
// `manual: true` (behind and auto-update is off: someone has to run the update) and `staleDays` (kept syncing on the
// old build for that many days, two or more, after the new one came out). state is
//   'old'    still on the upstream client: the member has to run the install command once
//   'bad'    on the family build but something is broken (update failing, hook off)
//   'behind' on an older family build: updates itself the next time Antigravity is used
//   'warn'   works, with something worth knowing (wrong account signed in, auto-update switched off, behind and
//            not going to update by itself)
//   'idle'   not seen for a week: listed, but nobody is nagged about it
//   'ok'     nothing to do

export function assessClientDevice(device, opts) {
  const o = opts || {};
  const zh = o.lang !== 'en';
  const now = Number(o.now) || Date.now();
  const version = String((device && device.version) || '').trim();
  const lastSeenAt = Number(device && device.lastSeenAt) || 0;
  const diag = (device && device.diag) || null;
  // A family build is `X.Y.Z` from 1.0.0 up (upstream is 0.x) or one of the first builds, `X.Y.Z-local.N`.
  const parse = (label) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-local\.(\d+))?$/.exec(String(label || '').trim());
    if (!m || (!m[4] && Number(m[1]) < 1)) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)];
  };
  const mine = parse(version);
  const stable = parse(o.stableLabel);
  const family = Boolean(mine);
  let behind = false;
  if (mine && stable) {
    for (let i = 0; i < 4; i++) {
      if (mine[i] !== stable[i]) {
        behind = mine[i] < stable[i];
        break;
      }
    }
  }
  const idle = Boolean(lastSeenAt) && now - lastSeenAt > 7 * 24 * 3600 * 1000;
  const issues = [];
  const add = (level, zhText, enText) => issues.push({ level, text: zh ? zhText : enText });
  const autoOff = Boolean((device && device.autoUpdateOff) || (diag && diag.autoUpdate === false));
  const stableSince = Number(o.stableSince) || 0;
  let manual = false;
  let staleDays = 0;

  if (!family) {
    add(
      'bad',
      '还在用原版客户端' + (version ? '（v' + version + '）' : '') + '，需要运行一次安装命令换成家庭组版本',
      'Still on the upstream client' + (version ? ' (v' + version + ')' : '') + ': needs the family install command once',
    );
  } else if (behind && autoOff) {
    manual = true;
    add(
      'warn',
      '版本落后（最新是 v' + o.stableLabel + '），这台设备关闭了自动更新，需要在上面运行 agy-family update',
      'Behind the newest build (v' + o.stableLabel + ') with auto-update off: run agy-family update on it',
    );
  } else if (behind) {
    // Still syncing on the old build days after the new one came out: the automatic update is not getting through.
    if (stableSince && lastSeenAt > stableSince) staleDays = Math.floor((lastSeenAt - stableSince) / (24 * 3600 * 1000));
    if (staleDays >= 2) {
      add(
        'warn',
        '新版 v' + o.stableLabel + ' 发布后又用了 ' + staleDays + ' 天，仍未自动更新',
        'Still not updated ' + staleDays + ' days into v' + o.stableLabel,
      );
    } else {
      staleDays = 0;
      add(
        'warn',
        '版本落后（最新是 v' + o.stableLabel + '），下次使用反重力时会自动更新',
        'Behind the newest build (v' + o.stableLabel + '); updates itself on next use',
      );
    }
  }
  if (diag) {
    if (diag.updErr) {
      add('bad', '自动更新失败：' + diag.updErr + (diag.pending ? '（待装 v' + diag.pending + '）' : ''), 'Auto-update failing: ' + diag.updErr);
    }
    if (diag.hook === false) add('bad', '反重力 hook 未启用，用量不会自动上报', 'Antigravity hook is off: usage is not reported automatically');
    else if (diag.hooks && (diag.hooks.pre === 'other' || diag.hooks.pre === 'missing')) {
      add('bad', diag.hooks.pre === 'missing' ? '家庭组钩子的“模型调用前检查”被删除，额度拦截失效' : '家庭组钩子被指向了其他程序，额度拦截不可信', diag.hooks.pre === 'missing' ? 'The pre-call check was removed from the family hook' : 'The family hook points to another program');
    }
    if (diag.codeOk === false) add('bad', '客户端代码与发布版本不一致，可能被修改过', 'Client code does not match its release: possibly modified');
    if (diag.launcher === false) add('bad', '钩子调用的启动器与安装版本不一致，可能被替换', 'The launcher the hooks call does not match the installed build');
    if (diag.autoUpdate === false && !manual) add('warn', '已关闭自动更新', 'Auto-update is switched off');
    if (diag.managed === false) add('warn', '尚未切换到自管理安装', 'Not yet on the self-managed install');
    if (diag.acct && diag.acct.status === 'mismatch') {
      const wrong = (diag.acct.src || []).filter((x) => x && x.m === false).map((x) => x.s);
      add(
        'warn',
        '当前登录的不是绑定的家庭组账号' + (wrong.length ? '（不一致的登录记录：' + wrong.join('、') + '）' : ''),
        'Signed in to an account other than the bound family one' + (wrong.length ? ' (' + wrong.join(', ') + ')' : ''),
      );
    } else if (diag.acct && diag.acct.status === 'unknown') {
      add('note', '读不到本机登录的账号（用量仍会计入）', 'Cannot read the signed-in account (usage is still counted)');
    }
    // The running Desktop App did not say who is signed in, so the account came from a stored record that can be stale.
    if (diag.acct && diag.acct.hub === 'busy') {
      add('note', '桌面版开着但没回答当前账号，暂按上次结果判断', 'Desktop App running but did not say who is signed in; using the last answer');
    } else if (diag.acct && diag.acct.hub === 'none' && diag.acct.primary === 'desktop-app-storage') {
      add('note', '没读到正在运行的桌面版，账号按桌面版的旧记录判断', 'No running Desktop App found; the account comes from its stored record');
    }
    // What the share guard stopped on this device.
    if (diag.guard && diag.guard.n > 0) {
      const g = diag.guard.last || {};
      const whyText = { budget: ['本机计数用完份额', 'share used up (device count)'], lock: ['份额已满被锁', 'share locked'], manual: ['被手动锁定', 'locked by the owner'], cap: ['达到消费上限', 'spending cap'], version: ['版本过旧', 'outdated client'] }[g.why] || [g.why || '', g.why || ''];
      const whereText = { turn: ['发消息时', 'at a new message'], mid: ['对话中途', 'mid-turn'], sub: ['子代理', 'in a subagent'] }[g.where] || ['', ''];
      const poolText = g.pool === 'thirdParty' ? 'Claude' : g.pool === 'gemini' ? 'Gemini' : (zh ? '全部模型' : 'all models');
      const when = g.at ? new Date(Number(g.at)).toLocaleString(zh ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      add(
        'note',
        '近 7 天拦截 ' + diag.guard.n + ' 次（最近：' + [when, whereText[0], poolText, whyText[0]].filter(Boolean).join('，') + '）',
        diag.guard.n + ' call(s) stopped in 7 days (latest: ' + [when, whereText[1], poolText, whyText[1]].filter(Boolean).join(', ') + ')',
      );
    }
    // Side Questions copy their parent conversation; these steps were found again and billed once (1.0.14 on).
    if (Number(diag.dup) > 0) {
      add('note', '侧边提问复制的重复记录 ' + diag.dup + ' 步，已只算一次', diag.dup + ' step(s) copied by Side Questions, billed once');
    }
    const stageNames = {
      'hook-pre': ['模型调用前的检查', 'pre-call check'], 'hook-stop': ['对话结束时', 'turn end'], statusline: ['状态栏', 'status line'],
      sync: ['后台同步', 'sync'], update: ['自动更新', 'auto-update'], launcher: ['启动', 'launcher'], notice: ['公告', 'notices'],
      cli: ['命令行', 'command line'], report: ['诊断上报', 'report'],
    };
    const recent = (Array.isArray(diag.errs) ? diag.errs : []).filter((e) => e && now - Number(e.at) < 24 * 3600 * 1000);
    if (recent.length) {
      const total = recent.reduce((sum, e) => sum + (Number(e.n) || 1), 0);
      const first = recent[0];
      const where = (stageNames[first.stage] || [first.stage, first.stage])[zh ? 0 : 1];
      const text = String(first.msg || '');
      const short = text.length > 90 ? text.slice(0, 89) + '…' : text;
      // A couple of network hiccups are normal; anything else, or repeated, is worth a look.
      const transient = recent.every((e) => /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR|fetch failed|aborted|timeout|HTTP_5\d\d/i.test(String(e.code || '') + ' ' + String(e.msg || '')));
      add(
        transient && total < 3 ? 'note' : 'warn',
        '最近 24 小时出错 ' + total + ' 次（' + where + '）：' + short,
        total + ' error(s) in the last 24 h (' + where + '): ' + short,
      );
    }
  } else if (device && device.accountStatus === 'mismatch') {
    add('warn', '账号不匹配（该设备未上报自检信息）', 'Account mismatch (no self-check from this device)');
  }
  if (idle) {
    add('note', '超过 7 天没有联络看板', 'Not seen for over 7 days');
  } else if (lastSeenAt && now - lastSeenAt > 48 * 3600 * 1000) {
    add('note', '超过 2 天没有联络看板', 'Not seen for over 2 days');
  }

  const has = (level) => issues.some((i) => i.level === level);
  const state = idle ? 'idle' : !family ? 'old' : has('bad') ? 'bad' : manual || staleDays ? 'warn' : behind ? 'behind' : has('warn') ? 'warn' : 'ok';
  const out = { state, family, behind, idle, issues };
  if (manual) out.manual = true;
  if (staleDays) out.staleDays = staleDays;
  return out;
}
