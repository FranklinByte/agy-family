// Activity chart, integrity event catalog, member drill-down detail, table rendering, and model mix.

export const SCRIPT_BOARD = `function fmtRateShort(r) {
  if (!r) return '';
  const fmtN = (n) => {
    const v = Number(n) || 0;
    return v >= 1 ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100)) : String(Math.round(v * 1000) / 1000);
  };
  return '$' + fmtN(r.input) + '/$' + fmtN(r.output) + '/$' + fmtN(r.cacheRead);
}

const seenHostedSources = new Set();
function syncHostedFilterButtons(tb) {
  const hostEl = document.getElementById('sourceFilter');
  if (!hostEl) return;
  for (const key of ['orca', 't3code', 'acp']) {
    if ((tb && tb[key + 'Usd'] > 0) || sourceFilter === key) {
      seenHostedSources.add(key);
    }
    const btn = hostEl.querySelector('button[data-src="' + key + '"]');
    if (btn) btn.hidden = !seenHostedSources.has(key);
  }
}

function sourceParts(sources, pctSuffix = 'Pct') {
  return Object.entries({ desktop: 'IDE', cli: 'CLI', orca: 'Orca', t3code: 'T3 Code', acp: 'ACP' })
    .filter(([key]) => sources?.[key + 'Usd'] > 0)
    .map(([key, label]) => label + ' ' + (sources[key + pctSuffix] || 0) + '%');
}

function updateFocusChip() {
  const chip = document.getElementById('telemetryFocusChip');
  if (!chip) return;
  if (focusedMemberDetail && expandedMemberId === focusedMemberDetail.id) {
    chip.style.display = 'inline-flex';
    chip.textContent = (lang === 'zh' ? '仅看：' : 'Focus: ') + focusedMemberDetail.name + ' ×';
    chip.title = lang === 'zh' ? '点击恢复全家庭组视图' : 'Click to show full family group';
  } else {
    chip.style.display = 'none';
  }
}

function renderActivityChart(d) {
  const svg = document.getElementById('hourlyChart');
  const tip = document.getElementById('chartTip');
  const head = document.getElementById('chartHeading');
  const isDaily = chartMode === 'daily';
  const focus = focusedMemberDetail && expandedMemberId === focusedMemberDetail.id ? focusedMemberDetail : null;
  updateFocusChip();

  document.querySelectorAll('#chartModeTabs button').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-mode') === chartMode);
  });

  if (head) {
    if (isDaily) {
      const nDays = ((focus ? focus.daily7d : d.dailyTrend) || []).length || 7;
      if (!focus && d.period === 'custom' && d.window?.fromDate) {
        const sLbl = fmtShortDate(d.window.fromDate);
        const eLbl = fmtShortDate(d.window.toDate || d.window.fromDate);
        head.textContent = lang === 'zh'
          ? (sLbl === eLbl ? sLbl : sLbl + '–' + eLbl) + ' 每日占比走势'
          : 'Daily share (' + (sLbl === eLbl ? sLbl : sLbl + '–' + eLbl) + ')';
      } else {
        head.textContent = lang === 'zh' ? '近 ' + nDays + ' 天每日占比走势' : 'Daily usage share (' + nDays + 'd)';
      }
    } else if (!focus && d.period === 'yesterday') {
      head.textContent = lang === 'zh' ? '昨日 24 小时用量占比节律' : 'Yesterday 24h usage rhythm';
    } else if (!focus && d.period === 'custom' && d.window?.days === 1 && d.window?.fromDate) {
      const sLbl = fmtShortDate(d.window.fromDate);
      head.textContent = lang === 'zh' ? sLbl + ' 24 小时用量占比节律' : sLbl + ' 24h usage rhythm';
    } else {
      head.textContent = t('hourlyTitle');
    }
    if (homeOn(d)) head.textContent = (lang === 'zh' ? '全车' : 'Everyone: ') + head.textContent;
  }

  const list = focus
    ? (isDaily ? (focus.daily7d || []) : (focus.hourly || []))
    : (isDaily ? (d.dailyTrend || []) : (d.hourly || []));
  if (!list.length) {
    svg.innerHTML = '';
    return;
  }

  const W = 560;
  const H = 150;
  const padL = 38;
  const padR = 8;
  const padT = 12;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const sumUsd = list.reduce((acc, x) => acc + (Number(x.usd) || 0), 0);
  const pctValues = list.map((x) => (x.sharePct !== undefined ? Number(x.sharePct) : (sumUsd > 0 ? Math.round(((Number(x.usd) || 0) / sumUsd) * 1000) / 10 : 0)));
  const rawMaxPct = Math.max(10, ...pctValues);
  const stepUnit = rawMaxPct <= 20 ? 10 : rawMaxPct <= 50 ? 25 : 50;
  const maxPct = Math.min(100, Math.ceil(rawMaxPct / stepUnit) * stepUnit);
  const offsetMs = (d.rules?.timezoneOffsetMin || 0) * 60000;
  const slotW = plotW / list.length;
  const barW = Math.max(5, Math.min(28, slotW - (list.length > 16 ? 4 : 9)));
  const tickStep = list.length <= 8 ? 1 : list.length <= 16 ? 2 : list.length <= 24 ? 4 : 5;

  const parts = [];
  [0, 0.5, 1].forEach((ratio) => {
    const y = padT + plotH * (1 - ratio);
    const val = maxPct * ratio;
    const lbl = val === 0 ? '0%' : (Number.isInteger(val) ? val : val.toFixed(1)) + '%';
    parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="' + (ratio === 0 ? 'var(--hairline-strong)' : 'var(--hairline)') + '" stroke-width="1" ' + (ratio > 0 ? 'stroke-dasharray="2 3"' : '') + '/>');
    parts.push('<text x="' + (padL - 6) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" font-family="var(--font-mono)" font-size="10" fill="var(--muted)">' + esc(lbl) + '</text>');
  });

  list.forEach((item, i) => {
    const pctVal = pctValues[i] || 0;
    const x = padL + i * slotW + (slotW - barW) / 2;
    const bh = item.usd > 0 ? Math.max(4, (pctVal / maxPct) * plotH) : 2;
    const y = padT + plotH - bh;
    const lbl = isDaily
      ? item.label
      : String(new Date(item.hourMs + offsetMs).getUTCHours()).padStart(2, '0') + ':00';

    const byMem = !focus && Array.isArray(item.byMember) && item.byMember.length > 0 ? item.byMember : null;
    let barRects = '';
    let memTip = '';
    if (item.usd > 0 && byMem) {
      let curBottom = padT + plotH;
      const segTotal = byMem.reduce((acc, bm) => acc + (Number(bm.usd) || 0), 0) || item.usd;
      barRects = byMem.map((bm, bi) => {
        const sh = bi === byMem.length - 1
          ? Math.max(1.5, curBottom - y)
          : Math.max(1.5, (Number(bm.usd || 0) / segTotal) * bh);
        const sy = Math.max(y, curBottom - sh);
        curBottom = sy;
        return '<rect class="h-bar-rect" x="' + x.toFixed(1) + '" y="' + sy.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1.5, sh).toFixed(1) + '" rx="' + (bi === byMem.length - 1 ? '2' : '0') + '" fill="' + esc(bm.color || 'var(--ink)') + '" fill-opacity="0.88"/>';
      }).join('');
      memTip = byMem.slice(0, 3).map((bm) => bm.name + ' ' + fmtUsd(bm.usd)).join(' / ');
    } else {
      const fill = item.usd > 0 ? (focus ? esc(focus.color || 'var(--primary)') : 'var(--ink)') : 'var(--surface-strong)';
      const opacity = item.usd > 0 ? '0.86' : '1';
      barRects = '<rect class="h-bar-rect" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" fill="' + fill + '" fill-opacity="' + opacity + '"/>';
    }

    parts.push(
      '<g class="h-bar-g" data-lbl="' + esc(lbl) + '" data-pct="' + pctVal + '" data-usd="' + item.usd + '" data-tok="' + (item.tokens || 0) + '" data-steps="' + (item.steps || 0) + '" data-mem="' + esc(memTip) + '">' +
        '<rect x="' + (padL + i * slotW).toFixed(1) + '" y="' + padT + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '" fill="transparent" style="cursor:pointer"/>' +
        barRects +
      '</g>'
    );
    if (i % tickStep === 0 || i === list.length - 1) {
      parts.push('<text x="' + (x + barW / 2).toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle" font-family="var(--font-mono)" font-size="10" fill="var(--muted)">' + esc(lbl) + '</text>');
    }
  });

  svg.innerHTML = parts.join('');
  svg.classList.remove('chart-pop');
  void svg.offsetWidth;
  svg.classList.add('chart-pop');
  svg.onmousemove = (e) => {
    const g = e.target.closest('.h-bar-g');
    if (!g) return;
    const lbl = g.getAttribute('data-lbl');
    const pct = Number(g.getAttribute('data-pct') || 0);
    const usd = Number(g.getAttribute('data-usd') || 0);
    const tok = Number(g.getAttribute('data-tok') || 0);
    const st = Number(g.getAttribute('data-steps') || 0);
    const memStr = g.getAttribute('data-mem') || '';
    tip.textContent = lbl + ' · ' + fmtPct(pct, usd) +
      (tok > 0 ? ' · ' + fmtTok(tok) : '') +
      ' · ' + st + (lang === 'zh' ? ' 轮 (' : ' steps (') + fmtUsd(usd) + ')' +
      (memStr ? ' · ' + memStr : '');
    tip.classList.add('show');
  };
  svg.onmouseleave = () => tip.classList.remove('show');
}

function describeIntegrityEvent(ev) {
  const kind = String(ev?.kind || '');
  const rawSummary = String(ev?.summary || '');
  const isZh = lang === 'zh';
  const catalog = {
    'bucket.rollback': {
      tagZh: '历史用量变小',
      tagEn: 'Usage dropped',
      titleZh: '历史用量变小（已保留原值）',
      titleEn: 'Past usage dropped (original kept)',
      fallbackZh: '某历史时段的本地用量记录比之前变小了，常见于删聊天记录或 IDE 撤回/压缩旧对话。系统已自动保留原数值，不会少算额度。',
      fallbackEn: 'Reported usage for a past hour dropped below a previously recorded total (deleting chats or IDE undo/compaction). Original total is preserved.',
    },
    'odometer.shrink': {
      tagZh: '本地对话减少',
      tagEn: 'Chat history shrank',
      titleZh: '本地历史对话记录减少',
      titleEn: 'Local chat history shrank',
      fallbackZh: '本机累计对话记录比之前变少了，常见于删除聊天会话、清理缓存或 IDE 撤回步骤。已上报统计不受影响。',
      fallbackEn: 'Local conversation files or step totals shrank compared to prior sync. Server totals remain intact.',
    },
    'device.limit': {
      tagZh: '设备数超限',
      tagEn: 'Device limit',
      titleZh: '新设备超出上限（已拦截）',
      titleEn: 'New device blocked (limit reached)',
      fallbackZh: '该成员绑定的设备数已达上限，新设备同步已被拒绝。如属正常换机，请在后台重置邀请码。',
      fallbackEn: 'This member hit the per-member device cap and a new device was blocked. Rotate their invite if they switched machines.',
    },
    'quota.unattributed': {
      tagZh: '额度异常消耗',
      tagEn: 'Unattributed drop',
      titleZh: '共享额度骤降（未查到对应上报）',
      titleEn: 'Unattributed quota drop',
      fallbackZh: '共享订阅池剩余额度明显下降，但同期未收到任何成员的新增用量记录，可能有成员在未开同步或切错账号的设备上消耗了额度。',
      fallbackEn: 'Shared weekly quota dropped noticeably while no member uploaded new usage — someone may be using an unsynced or mismatched device.',
    },
    'ghost.online': {
      tagZh: '疑似未报',
      tagEn: 'Suspect gap',
      titleZh: '共享池掉额期间疑似未上报',
      titleEn: 'Suspected unattributed usage',
      fallbackZh: '该成员在共享额度下降期间处于在线 0 上报、切号暂停或未同步状态，请核实本机同步是否正常开启。',
      fallbackEn: 'Member had zero reported usage, mismatch pause, or was offline during a shared quota drop.',
    },
    'quota.outlier': {
      tagZh: '额度冲突',
      tagEn: 'Quota conflict',
      titleZh: '异常订阅额度上报（已拒绝）',
      titleEn: 'Conflicting quota snapshot rejected',
      fallbackZh: '该成员上报的共享池剩余额度与主号同期核验值严重冲突，系统已忽略该异常值。',
      fallbackEn: 'Member reported a shared quota remaining % far lower than the authoritative master/peer check; ignored.',
    },
    'payload.anomaly': {
      tagZh: '数据异常',
      tagEn: 'Payload anomaly',
      titleZh: '上报用量比例异常（疑似篡改）',
      titleEn: 'Implausible usage payload detected',
      fallbackZh: '该设备上报了多轮对话但 Token 数为 0 或极低，疑似本地修改或缩水上报数据。',
      fallbackEn: 'Device reported multiple turns with zero or implausibly low tokens per step.',
    },
    'client.modified': {
      tagZh: '客户端被改',
      tagEn: 'Client modified',
      titleZh: '客户端与发布版本不一致',
      titleEn: 'Client differs from its release',
      fallbackZh: '该设备上报的客户端代码指纹与发布包不一致，或钩子调用的启动器被替换，客户端可能被修改过。',
      fallbackEn: 'The device reports client code that does not match its release, or a replaced launcher.',
    },
    'hook.off': {
      tagZh: '钩子被关',
      tagEn: 'Hook off',
      titleZh: '反重力钩子被关闭或改动',
      titleEn: 'Antigravity hook switched off or changed',
      fallbackZh: '该设备关闭、删除了家庭组的反重力钩子，或把它指向了其他程序：额度拦截失效。',
      fallbackEn: 'The family hook was switched off, removed or pointed elsewhere on this device.',
    },
    'counting.recount': {
      tagZh: '重算去重',
      tagEn: 'Recounted',
      titleZh: '升级后去掉了重复计费',
      titleEn: 'Duplicate billing removed after the upgrade',
      fallbackZh: '侧边提问会把原对话整段复制进新对话，旧版客户端把复制的部分又算了一遍；升级后已按“同一步只算一次”重算。',
      fallbackEn: 'Side Questions copy the parent conversation; older clients billed the copy again. Recounted once after the upgrade.',
    },
    'version.downgrade': {
      tagZh: '版本回退',
      tagEn: 'Version downgrade',
      titleZh: '客户端版本异常回退',
      titleEn: 'Client version downgraded',
      fallbackZh: '该设备客户端版本比之前上报的版本更旧，可能是手动降级或使用了修改版客户端。',
      fallbackEn: 'Device reverted to an older client version than previously observed.',
    },
    'session.wipe': ev?.severity === 'info'
      ? {
          tagZh: '常规删会话',
          tagEn: 'Chat removed',
          titleZh: '近期对话已移除',
          titleEn: 'Chat removed',
          fallbackZh: '检测到 1 条近期对话从本地移除，通常为侧边栏正常清理。已上报到服务端的统计不受影响。',
          fallbackEn: 'One recent conversation was removed locally (typical sidebar cleanup). Server totals remain intact.',
        }
      : {
          tagZh: '单会话删改',
          tagEn: 'Session wiped',
          titleZh: '单个历史会话消失或步数骤减',
          titleEn: 'Individual conversation wiped or shrank',
          fallbackZh: '匿名会话里程表检测到近期活跃的历史对话被删除或步数大幅减少（即使总步数持平或增加也会被捕获）。已上报到服务端的历史统计不受影响。',
          fallbackEn: 'Per-conversation anonymous odometer detected a vanished or shrunken active conversation. Server totals remain intact.',
        },
    'version.blocked': {
      tagZh: '版本被拦截',
      tagEn: 'Version blocked',
      titleZh: '低于最低客户端版本门禁（已拒收）',
      titleEn: 'Blocked by minimum version gate',
      fallbackZh: '该设备使用的客户端版本低于家庭组管理员设定的最低版本要求，同步已被拒绝。',
      fallbackEn: 'Sync rejected because the client version is below the admin-configured minimum version gate.',
    },
    'rate.underreport': {
      tagZh: '换算率偏低',
      tagEn: 'Low solo rate',
      titleZh: '单人活跃掉额换算率显著低于同组基准',
      titleEn: 'Solo-window usage rate significantly below peers',
      fallbackZh: '系统仅统计「仅该成员有新增上报、其他成员在线且无新增」的干净单人窗口，其每掉 1% 对应上报的金额与 Token 均明显低于同组其他成员均值，疑似存在按比例缩水上报。',
      fallbackEn: 'Across clean solo-active quota drop windows (peers online & idle), this member reported far less USD and tokens per 1% pool drop than peers.',
    },
    'lock.unknown-model': {
      tagZh: '未知模型',
      tagEn: 'Unknown model',
      titleZh: '锁定期间用了看板还不认识的模型',
      titleEn: 'Model the board does not know yet, used during a lock',
      fallbackZh: '看板不知道这个模型属于哪个额度池，所以不算绕过锁定；如果是新出的模型，收录后会自动归入对应的池。',
      fallbackEn: 'The board cannot tell which pool this model uses, so it is not counted as a bypass; a new model is placed in its pool once the board knows it.',
    },
    'lock.bypassed': {
      tagZh: '绕过锁定',
      tagEn: 'Lock bypassed',
      titleZh: '被锁定成员绕过客户端拦截继续使用',
      titleEn: 'Locked member bypassed client block',
      fallbackZh: '该成员在锁定期间仍有新增消费上报，疑似手动禁用了本地 Hook 或通过未安装 Hook 的客户端继续消耗共享额度。',
      fallbackEn: 'Member reported fresh usage while locked; likely disabled local hooks or used an unhooked client.',
    },
  };
  const info = catalog[kind] || {
    tagZh: kind || '风险提示',
    tagEn: kind || 'Risk notice',
    titleZh: '风险异常提示',
    titleEn: 'Risk anomaly detected',
    fallbackZh: rawSummary,
    fallbackEn: rawSummary,
  };

  let summary = rawSummary;
  if (isZh) {
    // Rewrite legacy jargon rows ("高水位" / "桶" / "DB 数") into plain human Chinese directly
    const legacyRb = rawSummary.match(/^(.+?)\\s+上报数据低于服务端高水位[（(]如\\s+(.+?)\\s+\\$([\\d.]+)\\s*->\\s*\\$([\\d.]+)[，,]\\s*共\\s*(\\d+)\\s*桶[）)]/);
    const legacyOdo = rawSummary.match(/^(.+?)\\s+本机对话统计异常回退[（(]DB\\s*数\\s*(\\d+)\\s*->\\s*(\\d+)[，,]\\s*历史轮次\\s*(\\d+)\\s*->\\s*(\\d+)[）)]/);
    const legacyDev = rawSummary.match(/^(.+?)\\s+试图绑定超出上限的新设备[（(]已达\\s*(\\d+)\\s*台上限[）)]/);
    const legacyUnattr = rawSummary.match(/^共享(.+?)由\\s*([\\d.]+)%\\s*骤降至\\s*([\\d.]+)%[（(]-([\\d.]+)%[）)][，,]但同窗口无任何成员用量上报(.*)$/);

    if (legacyRb) {
      const [, who, mod, pUsd, nUsd, cntStr] = legacyRb;
      const cnt = Number(cntStr) || 1;
      const prevN = Number(pUsd) || 0;
      const nextN = Number(nUsd) || 0;
      const mild = cnt === 1 && prevN > 0 && (prevN - nextN) / prevN < 0.35;
      const cause = mild
        ? '可能原因：在 IDE 中撤回/压缩了旧对话，或删除了少量历史消息。'
        : '可能原因：删除了本地聊天记录或清理了对话数据库。';
      const cntNote = cnt > 1 ? '（共涉及 ' + cnt + ' 个时段）' : '';
      summary = who + ' 的 ' + mod + ' 历史用量记录变小了（$' + pUsd + ' -> $' + nUsd + '）' + cntNote + '。' + cause + '系统已自动保留原数值，不会少算已用额度。';
    } else if (legacyOdo) {
      const [, who, db1, db2, st1, st2] = legacyOdo;
      summary = Number(db1) > Number(db2)
        ? who + ' 本机保存的历史对话文件变少了（对话文件 ' + db1 + ' -> ' + db2 + ' 个，累计轮次 ' + st1 + ' -> ' + st2 + '）。可能原因：删除了聊天会话或清理了本地缓存。已上报到服务端的统计不受影响。'
        : who + ' 本机历史对话累计轮次变少了（对话文件仍为 ' + db2 + ' 个，累计轮次 ' + st1 + ' -> ' + st2 + '）。可能原因：在 IDE 中撤回/重写了对话步骤或触发了上下文压缩。已上报到服务端的统计不受影响。';
    } else if (legacyDev) {
      const [, who, maxD] = legacyDev;
      summary = who + ' 尝试绑定超出上限的新设备（每人最多 ' + maxD + ' 台），系统已拒绝同步。可能原因：邀请码外泄或频繁换机，如属正常换机请在后台重置邀请码。';
    } else if (legacyUnattr) {
      const [, poolLbl, pPct, nPct, dPct, tail] = legacyUnattr;
      summary = '共享' + poolLbl + '从 ' + pPct + '% 骤降至 ' + nPct + '%（减少了 ' + dPct + '%），但同期未收到任何成员的新增用量记录' + (tail || '') + '。可能原因：有成员在未开同步或切错账号的设备上使用了家庭组额度。';
    } else if (!summary) {
      summary = info.fallbackZh;
    }
  } else {
    summary = info.fallbackEn;
  }

  return {
    tag: isZh ? info.tagZh : info.tagEn,
    title: isZh ? info.titleZh : info.titleEn,
    summary,
    explain: '',
  };
}

// How the owner's row describes itself. It must not read as a privilege: the owner usually has no share at all
// and only uses the account to test and look after the board.
function ownerShareLabel(quotaPct) {
  if (Number(quotaPct) === 0) return lang === 'zh' ? '主号 · 未分配额度' : 'Owner · no share';
  return lang === 'zh' ? '主号 · 份额 ' + quotaPct + '%' : 'Owner · ' + quotaPct + '% share';
}
function ownerShareNote(quotaPct) {
  if (Number(quotaPct) === 0) {
    return lang === 'zh'
      ? '主号没有分配额度；这里的用量是测试和维护看板时产生的，只作展示。'
      : 'The owner has no share; this usage comes from testing and maintaining the board and is shown for reference.';
  }
  return lang === 'zh' ? '主号的用量只作展示。' : 'The owner usage is shown for reference.';
}

async function loadMemberDetail(memberId, opts) {
  const silent = Boolean(opts && opts.silent);
  const box = document.getElementById('detail-cell-' + memberId);
  if (!box) return;
  const seq = ++detailReqSeq;
  if (!silent || !box.querySelector('.detail-grid')) {
    box.innerHTML =
      '<div class="detail-skel-wrap">' +
        '<div class="detail-skel-head"><span class="inline-spin"></span><span>' + (lang === 'zh' ? '加载成员明细中...' : 'Loading member details...') + '</span></div>' +
        '<div class="detail-grid">' +
          '<div class="detail-col"><div class="skel" style="width:92px;height:11px;margin-bottom:8px"></div><div class="skel" style="width:100%;height:12px;margin-bottom:6px"></div><div class="skel" style="width:86%;height:12px"></div></div>' +
          '<div class="detail-col"><div class="skel" style="width:108px;height:11px;margin-bottom:8px"></div><div class="skel" style="width:100%;height:34px"></div></div>' +
          '<div class="detail-col"><div class="skel" style="width:88px;height:11px;margin-bottom:8px"></div><div class="skel" style="width:100%;height:12px;margin-bottom:6px"></div><div class="skel" style="width:74%;height:12px"></div></div>' +
        '</div>' +
      '</div>';
  }
  const qs = buildBoardQueryParams(false);
  try {
    const res = await fetch('/api/board/member/' + encodeURIComponent(memberId) + '?' + qs.toString(), { headers: viewHeaders(), credentials: 'same-origin', redirect: 'error' });
    if (seq !== detailReqSeq) return;
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    if (seq !== detailReqSeq) return;
    const caps = d.caps || {};
    const q = d.quota || {};
    const isPoolMode = q.quotaMode === 'pool';
    const isSubMode = q.quotaMode === 'subscription';
    const quotaPct = q.quotaPct ?? 100;
    const tb = d.tokensBreakdown || {};
    const curServerVer = d.serverVersion || boardServerVersion || adminServerVersion || '';

    const subPoolItem = (lbl, poolObj) => {
      if (!poolObj || !poolObj.available) return '';
      const st = poolObj.status || 'ok';
      if (st === 'pending') {
        return '<div class="detail-pool-card is-pending">' +
          '<div class="detail-pool-head">' +
            '<span class="detail-pool-title">' + esc(lbl) + '</span>' +
            '<span class="detail-prov-tag">' + esc(lang === 'zh' ? '份额待核对' : 'Share pending') + '</span>' +
          '</div>' +
        '</div>';
      }
      const usedPool = Number(poolObj.memberPoolPct) || 0;
      if (q.immune) {
        // The owner: amount and reset time only.
        const cdOwner = fmtResetCountdown(poolObj.resetInMs);
        return '<div class="detail-pool-card">' +
          '<div class="detail-pool-head">' +
            '<span class="detail-pool-title-grp"><span class="detail-pool-title">' + esc(lbl) + '</span></span>' +
            '<span class="detail-pool-val mono">' +
              '<span class="detail-pool-est">' + esc(lang === 'zh' ? '估算' : 'Est.') + '</span>' +
              '<strong class="meter-pct">' + usedPool + '%</strong>' +
            '</span>' +
          '</div>' +
          '<div class="meter-track"><div class="meter-fill plain" style="width:' + Math.min(100, usedPool) + '%"></div></div>' +
          '<div class="detail-pool-meta mono">' +
            '<span>' + esc(ownerShareLabel(quotaPct)) + '</span>' +
            (cdOwner && !subQ ? '<span class="detail-pool-reset">' + esc(lang === 'zh' ? cdOwner + ' 后重置' : 'resets ' + cdOwner) + '</span>' : '') +
          '</div>' +
        '</div>';
      }
      const relPct = Number(poolObj.quotaUsedPct) || 0;
      const isZeroQ = quotaPct === 0 && !q.isAutoQuota;
      const barPct = isZeroQ ? (usedPool > 0 ? 100 : 0) : Math.min(100, relPct);
      const cd = fmtResetCountdown(poolObj.resetInMs);
      const overDiff = Math.round(Math.max(0, usedPool - quotaPct) * 10) / 10;
      const multiple = quotaPct > 0 ? Math.round((usedPool / quotaPct) * 10) / 10 : 0;
      let subLeft = '';
      if (isZeroQ) {
        subLeft = usedPool <= 0
          ? (lang === 'zh' ? '仅网页端 · 未分配额度' : 'Web-only · 0% share')
          : (lang === 'zh' ? '未分配额度 · 消耗总池 +' + usedPool + '%' : 'Used +' + usedPool + '% on 0% share');
      } else if (usedPool <= 0) {
        subLeft = lang === 'zh' ? '本轮暂未消耗' : 'No usage this cycle';
      } else if (st === 'over' && overDiff > 0) {
        subLeft = lang === 'zh'
          ? '超额 +' + overDiff + '% · ' + (multiple >= 1.5 ? '限额 ' + multiple + ' 倍' : '个人 ' + relPct + '%')
          : 'Over +' + overDiff + '% · ' + (multiple >= 1.5 ? multiple + '× limit' : relPct + '% of limit');
      } else if (st !== 'over' && relPct >= 100) {
        subLeft = lang === 'zh' ? '已用满个人限额 100%' : 'Personal limit 100%';
      } else {
        subLeft = lang === 'zh' ? '个人限额 ' + relPct + '%' : relPct + '% of limit';
      }
      const resetTxt = cd ? (lang === 'zh' ? cd + ' 后重置' : 'resets ' + cd) : '';
      const poolPendingArr = Array.isArray(poolObj.pendingMembers) ? poolObj.pendingMembers.filter(Boolean) : [];
      const poolPendingShort = formatPendingMembersShort(poolPendingArr, 2);
      const poolPendingFull = poolPendingArr.join(lang === 'zh' ? '、' : ', ');
      const provTag = poolObj.provisional
        ? '<span class="detail-prov-tag" title="' + esc(poolPendingFull
            ? (lang === 'zh' ? '等待 ' + poolPendingFull + ' 同步最新观测，当前按已上报用量估算' : 'Awaiting ' + poolPendingFull + ' to sync; value is estimated')
            : (lang === 'zh' ? '有设备尚未同步最新数据，当前为估算值' : 'Some devices have pending sync; value is estimated')) + '">' +
            esc(poolPendingShort
              ? (lang === 'zh' ? '待 ' + poolPendingShort + ' 同步' : 'awaiting ' + poolPendingShort)
              : (lang === 'zh' ? '含待同步' : 'pending sync')) +
          '</span>'
        : '';
      const poolBadge = st === 'over'
        ? '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '超额' : 'Over') + '</span>'
        : (st !== 'over' && relPct >= 100
            ? '<span class="ntag ntag-warn">' + esc(lang === 'zh' ? '已满额' : 'Full') + '</span>'
            : '');
      const detailLock = d.lock || null;
      const poolKey = poolObj.poolKey || '';
      const poolLockedHere = Boolean(
        detailLock?.locked &&
        (!Array.isArray(detailLock.lockedPools) || detailLock.lockedPools.length === 0 || (poolKey && detailLock.lockedPools.includes(poolKey))),
      );
      const poolDeferredHere = Boolean(
        !detailLock?.locked &&
        detailLock?.deferred &&
        (!Array.isArray(detailLock.deferredPools) || detailLock.deferredPools.length === 0 || (poolKey && detailLock.deferredPools.includes(poolKey))),
      );
      const poolLockBadge = poolLockedHere
        ? '<span class="ntag ntag-over" title="' + esc(detailLock.source === 'manual' ? (lang === 'zh' ? '管理员已手动锁定' : 'Manually locked') : (lang === 'zh' ? '该模型池已触发超额自动锁定' : 'Auto-locked for this pool')) + '">' + esc(detailLock.source === 'manual' ? (lang === 'zh' ? '手动锁' : 'Manual') : (lang === 'zh' ? '已锁' : 'Locked')) + '</span>'
        : poolDeferredHere
          ? '<span class="ntag ntag-warn" title="' + esc(poolPendingFull ? (lang === 'zh' ? '低消耗暂缓自动锁 · 待 ' + poolPendingFull + ' 同步' : 'Auto-lock held · awaiting ' + poolPendingFull) : (lang === 'zh' ? '低消耗暂缓自动锁' : 'Auto-lock held')) + '">' + esc(lang === 'zh' ? '暂缓锁' : 'Held') + '</span>'
          : '';
      const cardStateCls = st === 'over' ? ' is-over' : (st === 'warn' || relPct >= 100 ? ' is-warn' : '');
      return '<div class="detail-pool-card' + cardStateCls + '">' +
        '<div class="detail-pool-head">' +
          '<span class="detail-pool-title-grp"><span class="detail-pool-title">' + esc(lbl) + '</span>' + poolBadge + poolLockBadge + '</span>' +
          '<span class="detail-pool-val mono">' +
            '<span class="detail-pool-est">' + esc(lang === 'zh' ? '估算' : 'Est.') + '</span>' +
            '<strong class="meter-pct ' + esc(st) + '">' + usedPool + '%</strong>' +
            '<span class="detail-pool-cap">/ ' + quotaPct + '%</span>' +
          '</span>' +
        '</div>' +
        '<div class="meter-track"><div class="meter-fill ' + esc(st) + '" style="width:' + barPct + '%"></div></div>' +
        '<div class="detail-pool-meta mono">' +
          '<span>' + esc(subLeft) + '</span>' + provTag +
          (resetTxt ? '<span class="detail-pool-reset">' + esc(resetTxt) + '</span>' : '') +
        '</div>' +
      '</div>';
    };

    const shareWinItem = (lbl, winObj, usedUsd) => {
      const w = winObj || {};
      const st = q.immune ? 'plain' : isSubMode ? 'ok' : (w.quotaStatus || 'ok');
      const barPct = Math.min(100, (isSubMode || (q.immune && !isPoolMode)) ? (Number(w.sharePct) || 0) : q.immune ? (Number(w.poolUsedPct) || 0) : (Number(w.quotaUsedPct) || 0));
      const rightTxt = isPoolMode
        ? '<strong style="color:var(--ink)">' + (w.poolUsedPct || 0) + '%</strong> <span style="color:var(--muted)">/ ' + quotaPct + '% · ' + fmtUsd(usedUsd) + '</span>'
        : isSubMode
          ? '<strong style="color:var(--ink)">' + fmtPct(w.sharePct || 0, usedUsd) + '</strong> <span style="color:var(--muted)">· ' + fmtUsd(usedUsd) + '</span>'
          : '<strong style="color:var(--ink)">' + fmtPct(w.sharePct || 0, usedUsd) + '</strong> <span style="color:var(--muted)">/ ' + quotaPct + '% · ' + fmtUsd(usedUsd) + '</span>';
      return '<div class="detail-hist-row">' +
        '<div class="detail-win-head">' +
          '<span class="detail-hist-lbl">' + esc(lbl) + '</span>' +
          '<span class="mono">' + rightTxt + '</span>' +
        '</div>' +
        '<div class="meter-track"><div class="meter-fill ' + esc(st) + '" style="width:' + barPct + '%"></div></div>' +
      '</div>';
    };

    // ---- Subscription mode: what a member needs at a glance ----
    const subQ = isSubMode && q.subscription ? q.subscription : null;
    // What a day took of the weekly quota: from the quota readings inside this cycle (the figures of 这周每天用掉多少额度),
    // from reference cost for the days before it, which have no readings any more.
    const dayPoolPct = (x, key) => {
      const p = subQ && subQ[key];
      if (!p || !x) return 0;
      const at = Number(x.dayStartMs) || 0;
      if (p.daily && Number(p.cycleStartMs) > 0 && at + 86_400_000 > Number(p.cycleStartMs)) {
        return Number(p.daily[new Date(at + boardTzOffsetMin * 60000).toISOString().slice(0, 10)]) || 0;
      }
      return (Number(key === 'gemini' ? x.geminiUsd : x.thirdPartyUsd) || 0) * (Number(p.ratePctPerUsd) || 0);
    };
    const memberLock = d.lock || null;
    const poolLockedFor = (poolKey) => Boolean(memberLock?.locked &&
      (!Array.isArray(memberLock.lockedPools) || memberLock.lockedPools.length === 0 || (poolKey && memberLock.lockedPools.includes(poolKey))));
    const memberPoolCard = (fam, poolObj) => {
      if (!poolObj || !poolObj.available) return '';
      if (q.immune || poolObj.status === 'pending') return subPoolItem(fam, poolObj);
      const st = poolObj.status || 'ok';
      const used = Number(poolObj.memberPoolPct) || 0;
      const rel = Number(poolObj.quotaUsedPct) || 0;
      const isZeroQ = quotaPct === 0 && !q.isAutoQuota;
      const locked = poolLockedFor(poolObj.poolKey || '');
      const resetTm = fmtResetTimeShort(poolObj.resetAt, true);
      let badge = '';
      if (locked) badge = '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '已锁' : 'Locked') + '</span>';
      else if (st === 'over') badge = '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '超额' : 'Over') + '</span>';
      else if (rel >= 100) badge = '<span class="ntag ntag-warn">' + esc(lang === 'zh' ? '已用满' : 'Full') + '</span>';
      else if (st === 'warn') badge = '<span class="ntag ntag-warn">' + esc(lang === 'zh' ? '接近上限' : 'Near limit') + '</span>';
      const leftPct = Math.round((quotaPct - used) * 10) / 10;
      const leftTxt = isZeroQ
        ? (lang === 'zh' ? '未分配额度' : 'No share')
        : leftPct > 0
          ? (lang === 'zh' ? '还剩 ' + leftPct + '%' : leftPct + '% left')
          : leftPct < 0
            ? (lang === 'zh' ? '超出 ' + (-leftPct) + '%' : (-leftPct) + '% over')
            : (lang === 'zh' ? '已用完' : 'Used up');
      // Pace: where the week ends if the member keeps this speed (only after half a day of data).
      let foot = '';
      let footCls = '';
      if (locked) {
        foot = memberLock.source === 'manual'
          ? (lang === 'zh' ? '管理员已暂停这个模型' : 'Paused by the admin')
          : (lang === 'zh' ? '已用超，暂停使用；' + (resetTm ? resetTm + ' ' : '') + '重置后自动恢复' : 'Over the share; resumes after the reset' + (resetTm ? ' (' + resetTm + ')' : ''));
        footCls = ' is-over';
      } else if (!isZeroQ) {
        const start = Number(poolObj.cycleStartMs) || 0;
        const resetIn = Number(poolObj.resetInMs);
        const nowMs = Date.now();
        const elapsed = start ? nowMs - start : 0;
        // Pace from the last three days (today included), not from the start of the week: a member who used a lot
        // early on and then stopped was told they were heading over the share (owner, 2026-12-17). Until the week is
        // three days old, the week so far is the window.
        const dayKey = poolObj.poolKey === 'thirdParty' ? 'thirdParty' : 'gemini';
        const ratePct = Number(poolObj.ratePctPerUsd) || 0;
        const days3 = Array.isArray(d.daily7d) ? d.daily7d.slice(-3) : [];
        const winStart = days3.length === 3 ? Number(days3[0].dayStartMs) || 0 : 0;
        const recent = (ratePct > 0 || poolObj.daily) && winStart > 0 && start > 0 && winStart >= start && winStart < nowMs;
        const winMs = recent ? nowMs - winStart : elapsed;
        const winPct = recent ? days3.reduce((s, x) => s + dayPoolPct(x, dayKey), 0) : used;
        const basis = recent
          ? (lang === 'zh' ? '按最近 3 天的节奏' : 'At the pace of the last 3 days')
          : (lang === 'zh' ? '按本周目前的节奏' : 'At the pace so far this week');
        if (used > 0 && winMs >= 12 * 3_600_000 && Number.isFinite(resetIn) && resetIn > 0) {
          const projected = Math.round((used + winPct * resetIn / winMs) * 10) / 10;
          if (recent && winPct < 0.05) {
            foot = lang === 'zh' ? '最近 3 天几乎没用，照这样会停在约 ' + used + '%' : 'Hardly used in the last 3 days: set to stay near ' + used + '%';
          } else if (projected > quotaPct) {
            foot = lang === 'zh' ? basis + '，重置前大约到 ' + projected + '%，可能超出份额' : basis + ': about ' + projected + '% by the reset, may go over the share';
            footCls = ' is-warn';
          } else {
            foot = lang === 'zh' ? basis + '，重置前大约到 ' + projected + '%，在份额内' : basis + ': about ' + projected + '% by the reset, within the share';
          }
        } else if (used <= 0) {
          foot = lang === 'zh' ? '本周还没用' : 'Not used this week';
        }
      }
      const fillSt = locked ? 'over' : st;
      const barPct = isZeroQ ? (used > 0 ? 100 : 0) : Math.min(100, rel);
      const cardCls = locked || st === 'over' ? ' is-over' : (st === 'warn' || rel >= 100 ? ' is-warn' : '');
      return '<div class="detail-pool-card mp-card' + cardCls + '">' +
        '<div class="detail-pool-head">' +
          '<span class="detail-pool-title-grp"><span class="detail-pool-title">' + famLabelHtml(fam) + '</span>' + badge + '</span>' +
          '<span class="mp-left">' + esc(leftTxt) + '</span>' +
        '</div>' +
        '<div class="mp-nums mono"><strong class="mp-used ' + esc(fillSt) + '">' + used + '%</strong><span class="mp-cap">/ ' + quotaPct + '%</span></div>' +
        '<div class="meter-track"><div class="meter-fill ' + esc(fillSt) + '" style="width:' + barPct + '%"></div></div>' +
        (foot ? '<div class="mp-foot' + footCls + '">' + esc(foot) + '</div>' : '') +
        (poolObj.inherited && Number(poolObj.inherited.pct) > 0
          ? '<div class="mp-inherit">' + esc(lang === 'zh'
              ? '其中 ' + (poolObj.inherited.from || []).join('、') + '（已下车）用掉 ' + poolObj.inherited.pct + '%，算在这个车位上'
              : (poolObj.inherited.from || []).join(', ') + ' (left) used ' + poolObj.inherited.pct + '% of it; it counts against this seat') + '</div>'
          : '') +
      '</div>';
    };

    const kvTile = (lbl, mainVal, subVal) =>
      '<div class="detail-kv-tile">' +
        '<div class="detail-kv-lbl">' + esc(lbl) + '</div>' +
        '<div class="detail-kv-val mono" title="' + esc(mainVal + (subVal ? ' ' + subVal : '')) + '">' + esc(mainVal) + (subVal ? ' <span>' + esc(subVal) + '</span>' : '') + '</div>' +
      '</div>';
    const fourthTile = (tb.thinkingTokens || 0) > 0
      ? kvTile(lang === 'zh' ? '思考占比' : 'Thinking', (tb.thinkingShareOfOutPct || 0) + '%', '(' + fmtTok(tb.thinkingTokens) + ')')
      : (tb.cacheSavedUsd || 0) > 0
        ? kvTile(lang === 'zh' ? '缓存省约' : 'Cache saved', fmtUsd(tb.cacheSavedUsd), '')
        : kvTile(lang === 'zh' ? '对话轮次' : 'Steps', String(d.periodSteps || 0), lang === 'zh' ? '轮' : 'steps');
    const cacheGrid =
      '<div class="detail-kv-grid">' +
        kvTile(lang === 'zh' ? '新输入' : 'Input', fmtTok(tb.inputTokens || 0), '(' + fmtUsd(tb.inputUsd || 0) + ')') +
        kvTile(lang === 'zh' ? '输出' : 'Output', fmtTok(tb.outputTokens || 0), '(' + fmtUsd(tb.outputUsd || 0) + ')') +
        kvTile(lang === 'zh' ? '缓存读取' : 'Cache read', fmtTok(tb.cacheReadTokens || 0), '(' + fmtUsd(tb.cacheReadUsd || 0) + ')') +
        fourthTile +
      '</div>';
    const card1Meta = (tb.totalTokens || 0) > 0
      ? '<span class="detail-col-meta mono" style="color:var(--good)">' + (lang === 'zh' ? '缓存命中 ' : 'Cache ') + (tb.cacheHitPct || 0) + '%</span>'
      : '';

    const mColor = (lastBoardMembers[memberId] && lastBoardMembers[memberId].color) || 'var(--primary)';
    const d7List = Array.isArray(d.daily7d) ? d.daily7d : [];
    const maxD = Math.max(0.01, ...d7List.map((x) => Number(x.usd) || 0));
    const total7dUsd = d7List.reduce((acc, x) => acc + (Number(x.usd) || 0), 0);
    const total7dSteps = d7List.reduce((acc, x) => acc + (Number(x.steps) || 0), 0);
    const active7dDays = d7List.filter((x) => (Number(x.usd) || 0) > 0 || (Number(x.steps) || 0) > 0).length;
    const avg7dUsd = d7List.length > 0 ? total7dUsd / d7List.length : 0;
    const activeAvgUsd = active7dDays > 0 ? total7dUsd / active7dDays : 0;
    let peakDay = null;
    for (const x of d7List) {
      if ((Number(x.usd) || 0) > 0 && (!peakDay || Number(x.usd) > Number(peakDay.usd))) {
        peakDay = x;
      }
    }
    const fmtCompactUsd = (val) => {
      const n = Number(val) || 0;
      if (n <= 0) return '';
      if (n >= 10) return '$' + Math.round(n);
      if (n >= 0.1) return '$' + n.toFixed(1);
      return '$' + n.toFixed(2);
    };
    const subObjForD7 = isSubMode && q.subscription ? q.subscription : null;
    const subLimPool = subObjForD7
      ? (subObjForD7.limitingPool === 'thirdParty' ? subObjForD7.thirdParty : subObjForD7.gemini)
      : null;
    const subCycleStartMs = Number(
      subLimPool?.cycleStartMs || subObjForD7?.gemini?.cycleStartMs || subObjForD7?.thirdParty?.cycleStartMs || 0,
    ) || null;
    const todayIdx = d7List.length - 1;
    let cycleStartIdx = -1;
    if (subCycleStartMs && d7List.length > 0) {
      for (let idx = 0; idx < d7List.length; idx++) {
        const ds = Number(d7List[idx].dayStartMs) || 0;
        if (ds > 0 && subCycleStartMs >= ds && subCycleStartMs < ds + 86_400_000) {
          cycleStartIdx = idx;
          break;
        }
      }
    }
    let defaultD7Idx = todayIdx >= 0 ? todayIdx : 0;
    if (todayIdx >= 0 && (Number(d7List[todayIdx]?.usd) || 0) <= 0) {
      for (let idx = todayIdx - 1; idx >= 0; idx--) {
        if ((Number(d7List[idx]?.usd) || 0) > 0) {
          defaultD7Idx = idx;
          break;
        }
      }
    }
    const savedPinned = pinnedD7ByMember[memberId];
    const activeD7Idx =
      Number.isInteger(savedPinned) && savedPinned >= 0 && savedPinned < d7List.length
        ? savedPinned
        : defaultD7Idx;

    const renderD7ReadoutHtml = (idx) => {
      const x = d7List[idx];
      if (!x) return '<span class="d7-readout-right">' + esc(lang === 'zh' ? '暂无 7 天数据' : 'No 7d data') + '</span>';
      const isTod = idx === todayIdx;
      const isCyc = idx === cycleStartIdx;
      const badges =
        (isTod ? '<span class="d7-readout-badge">' + (lang === 'zh' ? '今' : 'Today') + '</span>' : '') +
        (isCyc ? '<span class="d7-readout-badge is-cycle">' + (lang === 'zh' ? '本轮起' : 'Cycle') + '</span>' : '');
      const u = Number(x.usd) || 0;
      const st = Number(x.steps) || 0;
      const tk = Number(x.tokens) || 0;
      const left =
        '<span class="d7-readout-left mono">' +
          '<span>' + esc(x.label) + '</span>' +
          badges +
          (u > 0 ? '<span>' + fmtUsd(u) + '</span>' : '') +
        '</span>';
      const rightParts = [];
      if (u > 0 || st > 0) {
        rightParts.push(st + (lang === 'zh' ? ' 轮' : ' steps'));
        if (tk > 0) rightParts.push(fmtTok(tk));
        if (total7dUsd > 0) rightParts.push((lang === 'zh' ? '占 7 天 ' : '7d ') + fmtPct(x.sharePct || 0, u));
      } else {
        rightParts.push(lang === 'zh' ? '当日无消耗' : 'No usage');
      }
      return left + '<span class="d7-readout-right mono">' + esc(rightParts.join(' · ')) + '</span>';
    };

    const avgLinePct = avg7dUsd > 0 && maxD > 0 ? Math.max(4, Math.min(96, Math.round((avg7dUsd / maxD) * 100))) : 0;
    const avgLayerHtml = avgLinePct > 0
      ? '<div class="d7-avg-layer">' +
          '<div class="d7-avg-line" style="bottom:' + avgLinePct + '%"></div>' +
          '<span class="d7-avg-lbl mono" style="bottom:calc(' + avgLinePct + '% + 2px)">' + (lang === 'zh' ? '均 ' : 'avg ') + esc(fmtCompactUsd(avg7dUsd)) + '</span>' +
        '</div>'
      : '';

    const bars7d = d7List.map((x, idx) => {
      const u = Number(x.usd) || 0;
      const barH = u > 0 ? Math.max(7, Math.round((u / maxD) * 100)) : 0;
      const cls =
        'mini-col' +
        (idx === activeD7Idx ? ' is-active' : '') +
        (idx === cycleStartIdx && idx > 0 ? ' is-cycle-start' : '');
      const valTag = u > 0 ? '<span class="mini-val mono">' + esc(fmtCompactUsd(u)) + '</span>' : '';
      return '<div class="' + cls + '" data-d7-idx="' + idx + '" tabindex="0">' +
        '<div class="mini-bar" style="height:' + (u > 0 ? barH + '%' : '3px') + ';background:' + (u > 0 ? esc(mColor) : 'var(--surface-strong)') + '">' +
          valTag +
        '</div>' +
      '</div>';
    }).join('');

    const hasSubTags = todayIdx >= 0 || cycleStartIdx >= 0;
    const axis7d = d7List.map((x, idx) => {
      const isTod = idx === todayIdx;
      const isCyc = idx === cycleStartIdx;
      const cls =
        'd7-day' +
        (isTod ? ' is-today' : '') +
        (idx === activeD7Idx ? ' is-active' : '');
      let subTag = '';
      if (isTod && isCyc) {
        subTag = '<span class="d7-day-tag is-today">' + (lang === 'zh' ? '今·本轮' : 'Now') + '</span>';
      } else if (isTod) {
        subTag = '<span class="d7-day-tag is-today">' + (lang === 'zh' ? '今' : 'Now') + '</span>';
      } else if (isCyc) {
        subTag = '<span class="d7-day-tag">' + (lang === 'zh' ? '本轮' : 'Cycle') + '</span>';
      } else if (hasSubTags) {
        subTag = '<span class="d7-day-tag" style="visibility:hidden">·</span>';
      }
      return '<div class="' + cls + '" data-d7-idx="' + idx + '">' +
        '<span class="mini-lbl mono">' + esc(x.label.slice(3)) + '</span>' +
        subTag +
      '</div>';
    }).join('');

    const d7SummaryHtml =
      '<div class="d7-summary">' +
        '<div class="d7-stat">' +
          '<div class="d7-stat-lbl">' + (lang === 'zh' ? '7 天合计' : '7d total') + '</div>' +
          '<div class="d7-stat-val mono">' + fmtUsd(total7dUsd) + '</div>' +
          '<div class="d7-stat-sub mono">' + active7dDays + '/7 ' + (lang === 'zh' ? '天活跃' : 'active') + '</div>' +
        '</div>' +
        '<div class="d7-stat">' +
          '<div class="d7-stat-lbl">' + (lang === 'zh' ? '7 日日均' : 'Daily avg') + '</div>' +
          '<div class="d7-stat-val mono">' + fmtUsd(avg7dUsd) + '</div>' +
          '<div class="d7-stat-sub mono">' + (active7dDays > 0 && active7dDays < 7
            ? (lang === 'zh' ? '活跃均 ' : 'act ') + fmtCompactUsd(activeAvgUsd)
            : total7dSteps + (lang === 'zh' ? ' 轮' : ' steps')) + '</div>' +
        '</div>' +
        '<div class="d7-stat">' +
          '<div class="d7-stat-lbl">' + (lang === 'zh' ? '单日峰值' : 'Peak day') + '</div>' +
          '<div class="d7-stat-val mono">' + (peakDay ? fmtUsd(peakDay.usd) : '—') + '</div>' +
          '<div class="d7-stat-sub mono">' + (peakDay ? esc(peakDay.label) : (lang === 'zh' ? '暂无消耗' : 'No usage')) + '</div>' +
        '</div>' +
      '</div>';

    const dayPools = d7List.map((x) => ({ g: Math.round(dayPoolPct(x, 'gemini') * 100) / 100, c: Math.round(dayPoolPct(x, 'thirdParty') * 100) / 100 }));
    const fmtDayPct = (v) => (v <= 0 ? '0%' : v < 0.1 ? '<0.1%' : (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + '%');
    // A share is weekly per pool, so a day's fair use is a seventh of it.
    const dailyAllow = !q.immune && quotaPct > 0 ? Math.round((quotaPct / 7) * 10) / 10 : 0;
    const maxPoolDay = Math.max(dailyAllow * 1.25, 0.1, ...dayPools.map((p) => Math.max(p.g, p.c)));
    const poolBarH = (v) => (v > 0 ? Math.max(6, Math.round((v / maxPoolDay) * 100)) + '%' : '2px');
    const poolBars7d = d7List.map((x, idx) => {
      const p = dayPools[idx];
      const cls = 'mini-col is-dual' + (idx === activeD7Idx ? ' is-active' : '') + (idx === cycleStartIdx && idx > 0 ? ' is-cycle-start' : '');
      return '<div class="' + cls + '" data-d7-idx="' + idx + '" tabindex="0"><div class="mini-pair">' +
        '<div class="mini-bar is-g' + (p.g > 0 ? '' : ' is-zero') + '" style="height:' + poolBarH(p.g) + '"></div>' +
        '<div class="mini-bar is-c' + (p.c > 0 ? '' : ' is-zero') + '" style="height:' + poolBarH(p.c) + '"></div>' +
      '</div></div>';
    }).join('');
    const allowLinePct = dailyAllow > 0 ? Math.max(4, Math.min(96, Math.round((dailyAllow / maxPoolDay) * 100))) : 0;
    const allowLayerHtml = allowLinePct > 0
      ? '<div class="d7-avg-layer">' +
          '<div class="d7-avg-line" style="bottom:' + allowLinePct + '%"></div>' +
          '<span class="d7-avg-lbl mono" style="bottom:calc(' + allowLinePct + '% + 2px)">' + esc((lang === 'zh' ? '每天可用 ' : 'daily fair use ') + dailyAllow + '%') + '</span>' +
        '</div>'
      : '';
    const pairTxt = (g, c) => FAM_ICON_SVG.gemini + '<span>' + esc(fmtDayPct(g)) + '</span>' + FAM_ICON_SVG.claude + '<span>' + esc(fmtDayPct(c)) + '</span>';
    const todayPools = todayIdx >= 0 ? dayPools[todayIdx] : { g: 0, c: 0 };
    const weekPools = dayPools.reduce((acc, p) => ({ g: acc.g + p.g, c: acc.c + p.c }), { g: 0, c: 0 });
    const poolSummaryHtml =
      '<div class="d7-summary">' +
        '<div class="d7-stat"><div class="d7-stat-lbl">' + (lang === 'zh' ? '今天' : 'Today') + '</div><div class="d7-stat-val mono mp-pair">' + pairTxt(todayPools.g, todayPools.c) + '</div></div>' +
        '<div class="d7-stat"><div class="d7-stat-lbl">' + (lang === 'zh' ? '近 7 天' : '7 days') + '</div><div class="d7-stat-val mono mp-pair">' + pairTxt(weekPools.g, weekPools.c) + '</div></div>' +
        '<div class="d7-stat"><div class="d7-stat-lbl">' + (lang === 'zh' ? '每天可用' : 'Daily fair use') + '</div><div class="d7-stat-val mono">' +
          (dailyAllow > 0 ? esc(dailyAllow + '%') : '—') + '</div><div class="d7-stat-sub mono">' +
          esc(dailyAllow > 0 ? (lang === 'zh' ? quotaPct + '% ÷ 7 天' : quotaPct + '% ÷ 7 days') : (q.immune ? (lang === 'zh' ? '主号不设份额' : 'Owner, no share') : '')) + '</div></div>' +
      '</div>';
    const renderPoolReadoutHtml = (idx) => {
      const x = d7List[idx];
      if (!x) return '<span class="d7-readout-right">' + esc(lang === 'zh' ? '暂无 7 天数据' : 'No 7d data') + '</span>';
      const p = dayPools[idx];
      const badges =
        (idx === todayIdx ? '<span class="d7-readout-badge">' + (lang === 'zh' ? '今' : 'Today') + '</span>' : '') +
        (idx === cycleStartIdx ? '<span class="d7-readout-badge is-cycle">' + (lang === 'zh' ? '本轮起' : 'Cycle') + '</span>' : '');
      const steps = Number(x.steps) || 0;
      return '<span class="d7-readout-left mono"><span>' + esc(x.label) + '</span>' + badges + '</span>' +
        '<span class="d7-readout-right mono mp-pair">' + (p.g > 0 || p.c > 0 || steps > 0
          ? pairTxt(p.g, p.c) + '<span class="mp-steps">' + esc(steps + (lang === 'zh' ? ' 轮' : ' steps')) + '</span>'
          : esc(lang === 'zh' ? '当天没用' : 'No usage')) + '</span>';
    };
    const readoutFor = (idx) => (subQ ? renderPoolReadoutHtml(idx) : renderD7ReadoutHtml(idx));

    const devRows = (d.devices || []).length
      ? '<div class="dev-list">' + d.devices.map((dev) => {
          const shortId = dev.deviceTag || ('#' + String(dev.deviceId || '').replace(/^#/, '').slice(-4));
          const plat = dev.platform || '';
          const devKind = dev.clientKind || d.lastClientKind || '';
          const devVer = dev.clientVersion || d.lastClientVersion || '';
          const devVerBadge = renderClientVersionTag(devKind, devVer, curServerVer);
          const netTxt = regionName(dev.country) || (lang === 'zh' ? '地区未知' : 'Region unknown');
          const usageTxt = (dev.tokens || 0) > 0
            ? (lang === 'zh' ? '用量占 ' : 'share ') + fmtPct(dev.sharePct || 0, dev.totalUsd)
            : (lang === 'zh' ? '这段时间没用' : 'No usage');
          return '<div class="dev-item">' +
            '<div class="dev-top">' +
              '<div class="dev-id-grp mono"><span class="dev-id-tag">' + esc(shortId) + '</span>' + (plat ? '<span>' + esc(plat) + '</span>' : '') + devVerBadge + '</div>' +
              '<span class="dev-time mono">' + esc((lang === 'zh' ? '最近联络 ' : 'Last seen ') + fmtAgo(dev.lastUpdatedAt)) + '</span>' +
            '</div>' +
            '<div class="dev-bot">' +
              '<span class="dev-net mono" title="' + esc(netTxt) + '">' + esc(netTxt) + '</span>' +
              '<span class="dev-usage mono">' + esc(usageTxt) + '</span>' +
            '</div>' +
            (hasAdminAuth() ? '<div class="dev-sync-line mono">' + esc(dev.usageThroughAt
              ? (lang === 'zh' ? '用量已同步至 ' : 'Synced through ') + new Date(dev.usageThroughAt).toLocaleString()
              : (lang === 'zh' ? '用量同步进度未知' : 'Usage coverage unknown')) + '</div>' : '') +
          '</div>';
        }).join('') + '</div>'
      : d.versionReports?.length ? '' : '<div class="detail-empty-slot">' + esc(lang === 'zh' ? '暂无已上报设备' : 'No devices reported') + '</div>';

    const srcHeadParts = sourceParts(d.sources);
    const card2Meta = srcHeadParts.length
      ? '<span class="detail-col-meta mono">' + esc(srcHeadParts.join(' · ')) + '</span>'
      : '';

    const estTip = lang === 'zh' ? '未知新模型枚举，按保守参考单价估算' : 'Fallback model pricing';
    const modList = d.modelBreakdown || [];
    const modRows = modList.length
      ? '<div class="detail-model-list">' + modList.slice(0, 8).map((m, i) => {
          const rTip = m.rate ? (lang === 'zh' ? '单价 (每 1M In/Out/Cache)：' : 'Rate/1M: ') + fmtRateShort(m.rate) : '';
          const c = CURSOR_TIMELINE_COLORS[i % CURSOR_TIMELINE_COLORS.length];
          const w = Math.max(3, Math.min(100, Number(m.sharePct) || 0));
          return '<div class="detail-model-item" title="' + esc(rTip) + '">' +
            '<div class="detail-model-head">' +
              '<span class="model-name">' + (famIcon(classifyModelFam(m.model)) || '<span class="dot" style="width:6px;height:6px;background:' + c + '"></span>') + '<span class="model-name-text">' + esc(m.model) + (m.isEstimated && hasAdminAuth() ? ' <span class="ntag ntag-gray" title="' + esc(estTip) + '">est</span>' : '') + '</span></span>' +
              '<span class="mono" style="white-space:nowrap;flex-shrink:0"><strong style="color:var(--ink)">' + fmtPct(m.sharePct, m.usd) + '</strong>' + (hasAdminAuth() ? ' <span style="color:var(--muted)">(' + fmtUsd(m.usd) + ')</span>' : '') + '</span>' +
            '</div>' +
            '<div class="detail-model-track"><div class="detail-model-fill" style="width:' + w + '%;background:' + c + '"></div></div>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="detail-empty-slot">' + esc(lang === 'zh' ? '当前窗口暂无模型用量' : 'No model usage in this window') + '</div>';
    const card3MetaParts = [];
    if (modList.length) card3MetaParts.push(modList.length + (lang === 'zh' ? ' 模型' : ' models'));
    card3MetaParts.push(Math.max(d.deviceCount || 0, d.versionReports?.length || 0) + (lang === 'zh' ? ' 台设备' : ' dev'));
    const card3Meta = '<span class="detail-col-meta mono">' + esc(card3MetaParts.join(' · ')) + '</span>';

    const auditList = d.recentIntegrityEvents || [];
    const auditEv = auditList.find((ev) => ev && ev.severity !== 'info') || auditList[0] || null;
    const shieldSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 1.8L13.2 4V7.8C13.2 11 10.9 13.4 8 14.3C5.1 13.4 2.8 11 2.8 7.8V4L8 1.8Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 5.4V8.5M8 10.8H8.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    const auditDesc = auditEv ? describeIntegrityEvent(auditEv) : null;
    const auditToneCls = auditEv
      ? (auditEv.severity === 'high' ? '' : auditEv.severity === 'info' ? ' is-info' : ' is-warn')
      : '';
    const auditTitle = auditDesc ? auditDesc.title : '';
    const auditDismissBtn = auditEv && hasAdminAuth()
      ? '<button type="button" class="detail-audit-dismiss" data-dismiss-int="' + esc(auditEv.id) + '" data-dismiss-mid="' + esc(memberId) + '">' + esc(lang === 'zh' ? '忽略' : 'Dismiss') + '</button>'
      : '';
    const card3Audit = auditEv && auditDesc
      ? '<div class="detail-audit-box' + auditToneCls + '">' +
          '<div class="detail-audit-head"><span>' + shieldSvg + esc(auditTitle) + '</span><span class="detail-audit-right"><span class="detail-audit-time mono">' + esc(fmtAgo(auditEv.detected_at)) + '</span>' + auditDismissBtn + '</span></div>' +
          '<div class="detail-audit-body">' + esc(auditDesc.summary) + '</div>' +
          (auditDesc.explain ? '<div class="detail-audit-explain">' + esc(auditDesc.explain) + '</div>' : '') +
        '</div>'
      : '';
    const card3Foot = '<div class="detail-foot-meta mono"><span>' + esc(lang === 'zh' ? '本窗口累计' : 'Window total') + '</span><span>' + (d.periodSteps || 0) + (lang === 'zh' ? ' 轮 · ' : ' steps · ') + fmtTok(d.periodTokens || 0) + '</span></div>';
    const card3Bottom = card3Audit + (subQ ? '' : card3Foot);

    const subResetCd = subQ ? fmtResetCountdown(subQ.resetInMs) : '';
    const subResetTm = subQ ? fmtResetTimeShort(subQ.resetAt, true) : '';
    const subResetMeta = subResetCd
      ? '<span class="detail-col-meta mono">' + esc(lang === 'zh' ? subResetCd + ' 后重置' + (subResetTm ? '（' + subResetTm + '）' : '') : 'resets in ' + subResetCd + (subResetTm ? ' (' + subResetTm + ')' : '')) + '</span>'
      : '';
    // Subscription mode keeps only the two pools: how much of the share is used, what is left, the pace.
    const detailWinHtml = subQ
      ? memberPoolCard('Gemini', subQ.gemini) + memberPoolCard('Claude', subQ.thirdParty)
      : '<div class="detail-hist-box">' +
          shareWinItem(lang === 'zh' ? '今日' : 'Daily', q.today, caps.dailyUsedUsd) +
          shareWinItem(lang === 'zh' ? '近 7 天' : '7 days', q.weekly, caps.weeklyUsedUsd) +
          shareWinItem(lang === 'zh' ? '本周期' : 'Cycle', q.cycle, caps.cycleUsedUsd) +
        '</div>';

    // ---- 核对明细: the numbers behind the panel, for members who want to check them ----
    let auditSectHtml = '';
    if (subQ) {
      const periodLbl = (lang === 'zh'
        ? { today: '今天', yesterday: '昨天', week: '近 7 天', cycle: '本周期', days30: '近 30 天', custom: '所选时段' }
        : { today: 'Today', yesterday: 'Yesterday', week: '7 days', cycle: 'This cycle', days30: '30 days', custom: 'Selected range' })[d.period] || (lang === 'zh' ? '当前时段' : 'This range');
      const fmtDayTime = (ms) => {
        const dt = new Date(Number(ms));
        return String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0') + ' ' +
          String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0');
      };
      const basisAmt = (basis, v) => (basis === 'usd' ? fmtUsd(v) : basis === 'tokens' ? fmtTok(v) + ' tokens' : v + (lang === 'zh' ? ' 轮' : ' steps'));
      const formulaLine = (fam, poolObj) => {
        if (!poolObj || !poolObj.available) return '';
        const a = poolObj.audit || null;
        const used = Number(poolObj.memberPoolPct) || 0;
        let body = '';
        if (!a) {
          body = lang === 'zh' ? '暂无数据' : 'No data';
        } else if (poolObj.status === 'pending') {
          body = lang === 'zh' ? '主号已有消耗，但还没有成员上报对应用量，等同步后再分摊' : 'Waiting for reported usage before splitting';
        } else if (a.method === 'timeline') {
          // Split by time: each drop of the pool goes to whoever was using it when it happened.
          const parts = [];
          if (a.soloPct > 0) {
            parts.push(lang === 'zh' ? '只有你在用时池子掉的 ' + a.soloPct + '%' : a.soloPct + '% lost while only you were using it');
          }
          if (a.sharedPct > 0) {
            parts.push(lang === 'zh' ? '和别人同时在用时按用量分到 ' + a.sharedPct + '%' : a.sharedPct + '% as your part of what was lost while others used it too');
          }
          if (a.afterPct > 0) {
            parts.push(lang === 'zh'
              ? '读数之后又用了 ' + fmtUsd(a.afterUsd) + '，按每 $1 ≈ ' + poolObj.ratePctPerUsd + '% 折算 ' + a.afterPct + '%'
              : 'after the reading ' + fmtUsd(a.afterUsd) + ' at ' + poolObj.ratePctPerUsd + '%/$ = ' + a.afterPct + '%');
          }
          const head = lang === 'zh'
            ? '主号本周已用 ' + a.poolConsumedPct + '%' + (a.readingAt ? '（' + fmtDayTime(a.readingAt) + ' 读数）' : '') + '，按时段分：池子每掉一段，算给那段时间里在用的人'
            : 'Pool used ' + a.poolConsumedPct + '%' + (a.readingAt ? ' (read ' + fmtDayTime(a.readingAt) + ')' : '') + ', split by time: each drop goes to whoever was using the pool then';
          if (!parts.length) {
            body = head + (lang === 'zh'
              ? (a.memberAmount > 0 ? '；你用的时段里池子没有往下掉，你是 0%' : '；本周你没有用这类额度，你是 0%')
              : (a.memberAmount > 0 ? '; the pool did not go down while you used it: 0%' : '; you did not use this pool this week: 0%'));
          } else {
            body = head + (lang === 'zh' ? '。你：' : '. You: ') + parts.join(lang === 'zh' ? '，加上 ' : ', plus ') + (lang === 'zh' ? '，合计 ≈ ' : ', total ≈ ') + used + '%';
          }
        } else if (!(a.familyAmount > 0) && !(a.afterPct > 0)) {
          body = lang === 'zh' ? '本周全组还没有这类用量，你是 0%' : 'No usage in this pool this week: 0%';
        } else {
          const parts = [];
          if (a.familyAmount > 0) {
            parts.push(lang === 'zh'
              ? '主号本周已用 ' + a.poolConsumedPct + '%' + (a.readingAt ? '（' + fmtDayTime(a.readingAt) + ' 读数）' : '') +
                ' × 你占全组用量 ' + a.sharePct + '%（' + basisAmt(a.basis, a.memberAmount) + ' ÷ ' + basisAmt(a.basis, a.familyAmount) + '）'
              : 'Pool used ' + a.poolConsumedPct + '%' + (a.readingAt ? ' (read ' + fmtDayTime(a.readingAt) + ')' : '') +
                ' × your share ' + a.sharePct + '% (' + basisAmt(a.basis, a.memberAmount) + ' / ' + basisAmt(a.basis, a.familyAmount) + ')');
          }
          if (a.afterPct > 0) {
            parts.push(lang === 'zh'
              ? '读数之后又用了 ' + fmtUsd(a.afterUsd) + '，按每 $1 ≈ ' + poolObj.ratePctPerUsd + '% 折算 ' + a.afterPct + '%'
              : 'after the reading ' + fmtUsd(a.afterUsd) + ' at ' + poolObj.ratePctPerUsd + '%/$ = ' + a.afterPct + '%');
          }
          body = parts.join(lang === 'zh' ? '，加上 ' : ', plus ') + (lang === 'zh' ? '，合计 ≈ ' : ', total ≈ ') + used + '%';
        }
        if (lang === 'zh' && memberId !== myMemberId) body = body.split('你').join('TA'); // anyone can open anyone
        return '<div class="audit-formula"><span class="audit-fam">' + famLabelHtml(fam) + '</span><span class="audit-formula-body">' + esc(body) + '</span></div>';
      };
      const dayRowsHtml = d7List.map((x, idx) => {
        const p = dayPools[idx];
        const st = Number(x.steps) || 0;
        const empty = !(st > 0 || (Number(x.usd) || 0) > 0);
        return '<tr' + (empty ? ' class="is-empty"' : '') + '>' +
          '<td>' + esc(x.label) + (idx === todayIdx ? ' <span class="audit-today">' + esc(lang === 'zh' ? '今' : 'today') + '</span>' : '') + '</td>' +
          '<td>' + st + '</td><td>' + esc(fmtTok(Number(x.tokens) || 0)) + '</td><td>' + esc(fmtUsd(x.usd)) + '</td>' +
          '<td>' + esc(fmtDayPct(p.g)) + '</td><td>' + esc(fmtDayPct(p.c)) + '</td></tr>';
      }).join('');
      const hourly = Array.isArray(d.hourly) ? d.hourly : [];
      const maxHourTok = Math.max(1, ...hourly.map((h) => Number(h.tokens) || 0));
      const activeHours = hourly.filter((h) => (Number(h.steps) || 0) > 0 || (Number(h.tokens) || 0) > 0).length;
      const hourBars = hourly.map((h) => {
        const tk = Number(h.tokens) || 0;
        const dt = new Date(Number(h.hourMs));
        const hh = dt.getHours();
        const tip = String(hh).padStart(2, '0') + ':00–' + String((hh + 1) % 24).padStart(2, '0') + ':00 · ' +
          (Number(h.steps) || 0) + (lang === 'zh' ? ' 轮 · ' : ' steps · ') + fmtTok(tk) + ' tokens · ' + fmtUsd(h.usd);
        return '<div class="h24-col" title="' + esc(tip) + '"><div class="h24-bar' + (tk > 0 ? '' : ' is-zero') + '" style="height:' +
          (tk > 0 ? Math.max(8, Math.round((tk / maxHourTok) * 100)) + '%' : '2px') + ';' + (tk > 0 ? 'background:' + esc(mColor) : '') + '"></div></div>';
      }).join('');
      const hourAxis = hourly.map((h, i) => '<span>' + (i % 6 === 0 ? String(new Date(Number(h.hourMs)).getHours()).padStart(2, '0') + ':00' : '') + '</span>').join('');
      const thinkTxt = (tb.thinkingTokens || 0) > 0 ? (lang === 'zh' ? '（含思考 ' + fmtTok(tb.thinkingTokens) + '）' : ' (incl. thinking ' + fmtTok(tb.thinkingTokens) + ')') : '';
      const auditSummary = periodLbl + ' ' + (d.periodSteps || 0) + (lang === 'zh' ? ' 轮 · ' : ' steps · ') + fmtTok(d.periodTokens || 0) + ' tokens · ' + (lang === 'zh' ? '参考 ' : 'ref ') + fmtUsd(d.periodUsd || 0);
      // On our page this is the 怎么算的 tab of the details, so it is always unfolded.
      let auditOpen = homeOn(lastBoardData);
      try { auditOpen = auditOpen || localStorage.getItem('agf_audit_open') === '1'; } catch {}
      auditSectHtml =
        '<details class="audit-sect"' + (auditOpen ? ' open' : '') + '>' +
          '<summary><span class="audit-title">' + esc(lang === 'zh' ? '核对明细' : 'Check the numbers') + '</span>' +
            '<span class="audit-sum mono">' + esc(auditSummary) + '</span>' +
            '<span class="audit-hint">' + esc(lang === 'zh' ? '按天 · 按小时 · 额度怎么算的' : 'by day · by hour · how the % is worked out') + '</span></summary>' +
          '<div class="audit-grid">' +
            '<div class="audit-col">' +
              '<div class="audit-h">' + esc(lang === 'zh' ? '额度怎么算的（本周）' : 'How the share is worked out (this week)') + '</div>' +
              formulaLine('Gemini', subQ.gemini) + formulaLine('Claude', subQ.thirdParty) +
              '<div class="audit-note">' + esc(lang === 'zh'
                ? '主号的已用比例来自 Google 给主号的真实读数；全组每人的用量由各自客户端上报。参考费用按各模型公开单价从 token 数算出，只用来按比例分摊，不是实际扣费。'
                : 'The pool figure is Google’s own reading for the owner account; usage is what each member’s client reported. Reference cost is computed from tokens at public model prices and only splits the pool; nobody is charged.') + '</div>' +
            '</div>' +
            '<div class="audit-col">' +
              '<div class="audit-h">' + esc(lang === 'zh' ? '按天明细（近 7 天）' : 'By day (last 7 days)') + '</div>' +
              '<table class="audit-table mono"><thead><tr><th>' + esc(lang === 'zh' ? '日期' : 'Day') + '</th><th>' + esc(lang === 'zh' ? '轮次' : 'Steps') + '</th><th>Tokens</th><th>' + esc(lang === 'zh' ? '参考费用' : 'Ref. cost') + '</th><th>' + FAM_ICON_SVG.gemini + '</th><th>' + FAM_ICON_SVG.claude + '</th></tr></thead>' +
              '<tbody>' + dayRowsHtml + '</tbody></table>' +
            '</div>' +
            '<div class="audit-col">' +
              '<div class="audit-h">' + esc(periodLbl + (lang === 'zh' ? ' Token 构成' : ' token mix')) + '</div>' +
              '<div class="audit-kv mono">' +
                '<span>' + esc(lang === 'zh' ? '新输入' : 'Input') + '</span><span>' + esc(fmtTok(tb.inputTokens || 0) + ' · ' + fmtUsd(tb.inputUsd || 0)) + '</span>' +
                '<span>' + esc(lang === 'zh' ? '输出' : 'Output') + '</span><span>' + esc(fmtTok(tb.outputTokens || 0) + thinkTxt + ' · ' + fmtUsd(tb.outputUsd || 0)) + '</span>' +
                '<span>' + esc(lang === 'zh' ? '缓存读取' : 'Cache read') + '</span><span>' + esc(fmtTok(tb.cacheReadTokens || 0) + ' · ' + fmtUsd(tb.cacheReadUsd || 0)) + '</span>' +
                '<span>' + esc(lang === 'zh' ? '合计' : 'Total') + '</span><span>' + esc(fmtTok(d.periodTokens || 0) + ' · ' + (d.periodSteps || 0) + (lang === 'zh' ? ' 轮 · ' : ' steps · ') + fmtUsd(d.periodUsd || 0)) + '</span>' +
              '</div>' +
              '<div class="audit-h">' + esc(lang === 'zh' ? '最近 24 小时（每小时，鼠标移上去看明细）' : 'Last 24 hours (hover a bar)') + '<span class="audit-h-meta">' + esc(lang === 'zh' ? activeHours + ' 个小时有用量' : activeHours + ' active hours') + '</span></div>' +
              '<div class="h24-plot">' + hourBars + '</div>' +
              '<div class="h24-axis mono">' + hourAxis + '</div>' +
            '</div>' +
          '</div>' +
        '</details>';
    }

    box.innerHTML =
      '<div class="detail-grid' + (silent ? '' : ' agf-reveal') + '">' +
        '<div class="detail-col">' +
          '<div class="detail-col-head"><h4>' + (subQ ? (lang === 'zh' ? '本周额度' : 'This week') : isSubMode ? (lang === 'zh' ? '本轮限额与历史用量' : 'Quota limits & history') : (lang === 'zh' ? '多窗口占比与费用' : 'Window shares & cost')) + '</h4>' + (subQ ? subResetMeta : card1Meta) + '</div>' +
          '<div class="detail-win-list">' +
            detailWinHtml +
          '</div>' +
          (subQ ? '' : cacheGrid) +
        '</div>' +
        '<div class="detail-col">' +
          '<div class="detail-col-head"><h4>' + (subQ ? (lang === 'zh' ? '每天用掉的额度' : 'Share used per day') : (lang === 'zh' ? '近 7 天走势' : '7-day trend')) + '</h4>' + (subQ ? '<span class="detail-col-meta mono">' + esc(lang === 'zh' ? '近 7 天 · 估算' : 'last 7 days · est.') + '</span>' : card2Meta) + '</div>' +
          (subQ ? poolSummaryHtml : d7SummaryHtml) +
          '<div class="d7-chart' + (subQ ? ' is-pools' : '') + '" data-d7-member="' + esc(memberId) + '">' +
            '<div class="d7-plot">' + (subQ ? allowLayerHtml + poolBars7d : avgLayerHtml + bars7d) + '</div>' +
            '<div class="d7-axis">' + axis7d + '</div>' +
          '</div>' +
          '<div class="d7-readout" id="d7Readout_' + esc(memberId) + '">' + readoutFor(activeD7Idx) + '</div>' +
        '</div>' +
        '<div class="detail-col">' +
          '<div class="detail-col-head"><h4>' + (subQ ? (lang === 'zh' ? '常用模型与设备' : 'Models & devices') : (lang === 'zh' ? '模型占比与设备' : 'Models & devices')) + '</h4>' + card3Meta + '</div>' +
          modRows +
          '<div class="detail-dev-dock">' +
            renderVersionReports((d.versionReports || []).filter((r) => r.status === 'blocked' || r.status === 'update'), false) + devRows +
            card3Bottom +
          '</div>' +
        '</div>' +
      '</div>' + auditSectHtml;
    const auditEl = box.querySelector('details.audit-sect');
    if (auditEl) {
      auditEl.addEventListener('toggle', () => {
        try { localStorage.setItem('agf_audit_open', auditEl.open ? '1' : '0'); } catch {}
      });
    }

    const d7ChartEl = box.querySelector('.d7-chart');
    const d7ReadoutEl = box.querySelector('.d7-readout');
    if (d7ChartEl && d7ReadoutEl && d7List.length > 0) {
      let currentPinned = activeD7Idx;
      const setD7Highlight = (idx) => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= d7List.length) return;
        d7ChartEl.querySelectorAll('[data-d7-idx]').forEach((el) => {
          el.classList.toggle('is-active', Number(el.getAttribute('data-d7-idx')) === idx);
        });
        d7ReadoutEl.innerHTML = readoutFor(idx);
      };
      d7ChartEl.querySelectorAll('[data-d7-idx]').forEach((el) => {
        const idx = Number(el.getAttribute('data-d7-idx'));
        el.addEventListener('mouseenter', () => {
          d7ChartEl.classList.add('is-hovering');
          setD7Highlight(idx);
        });
        el.addEventListener('focus', () => {
          d7ChartEl.classList.add('is-hovering');
          setD7Highlight(idx);
        });
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          currentPinned = idx;
          pinnedD7ByMember[memberId] = idx;
          setD7Highlight(idx);
        });
      });
      d7ChartEl.addEventListener('mouseleave', () => {
        d7ChartEl.classList.remove('is-hovering');
        setD7Highlight(currentPinned);
      });
    }

    // Our page keeps the charts below on everyone: they are out of sight when a row is opened.
    focusedMemberDetail = homeOn(lastBoardData) ? null : d;
    if (lastBoardData) {
      renderActivityChart(lastBoardData);
      renderModelBreakdown(lastBoardData);
    }
  } catch (e) {
    box.innerHTML = '<div style="font-size:12px;color:var(--danger)">' + esc(e.message) + '</div>';
  }
}

// The owner (family master account) holds no share and only uses it for testing: always listed last.
function isOwnerRow(m) {
  return Boolean(m && (m.quotaImmune || m.role === 'manager'));
}

function ownerLast(members) {
  const list = members || [];
  return list.filter((m) => !isOwnerRow(m)).concat(list.filter((m) => isOwnerRow(m)));
}

// Strip above the member table, subscription mode: one tank per weekly pool of the master account. The whole bar is
// that pool's week; each member's part is as wide as what they used of it, the part past their own share is red,
// what is left stays empty. (The $ ribbon it replaces priced both pools together, so the Claude pool hardly showed.)
// Readings are the current weekly cycle whatever period the board is filtered to.
const fmtTankPct = (x) => (Math.round((Number(x) || 0) * 10) / 10) + '%';
function poolTankRow(d, key, famLabel) {
  let consumed = null;
  let remaining = null;
  let resetInMs = null;
  let pending = 0;
  const segs = [];
  for (const m of d.members || []) {
    const p = m.subscriptionUsage && m.subscriptionUsage[key];
    if (!p || !p.available) continue;
    if (Number.isFinite(Number(p.poolConsumedPct))) consumed = Math.max(consumed || 0, Number(p.poolConsumedPct));
    if (Number.isFinite(Number(p.poolRemainingPct))) remaining = remaining === null ? Number(p.poolRemainingPct) : Math.min(remaining, Number(p.poolRemainingPct));
    if (Number(p.resetInMs) > 0) resetInMs = Number(p.resetInMs);
    if (p.status === 'pending') {
      pending += 1;
      continue;
    }
    const used = Number(p.memberPoolPct) || 0;
    if (used > 0) segs.push({ m, p, used });
  }
  if (consumed === null && remaining === null) return null;
  const consumedPct = consumed !== null ? consumed : Math.max(0, 100 - remaining);
  segs.sort((a, b) => (Number(isOwnerRow(a.m)) - Number(isOwnerRow(b.m))) || (b.used - a.used));
  const total = segs.reduce((s, x) => s + x.used, 0);
  // Used per the master's reading but reported by nobody (charged to nobody).
  const unmatched = consumedPct - total > 1 ? consumedPct - total : 0;
  // What is left is the master's reading, unless members have clearly used more since (rounding is not that).
  const rest = Math.max(0, 100 - (total - consumedPct > 1 ? total : consumedPct));
  // Usage after the latest reading can push the members past 100%: widths are scaled, labels keep the real numbers.
  const scale = total + unmatched > 100 ? 100 / (total + unmatched) : 1;
  const zh = lang === 'zh';
  const seg = (cls, width, color, jump, tip, full, short) =>
    '<div class="tank-seg' + cls + '"' + (jump ? ' data-jump-member="' + esc(jump) + '"' : '') +
      ' style="width:' + (width * scale).toFixed(2) + '%' + (color ? ';background:' + esc(color) : '') + '" title="' + esc(tip) + '">' +
      '<span class="tank-txt tank-full">' + full + '</span>' + (short ? '<span class="tank-txt tank-short">' + short + '</span>' : '') +
    '</div>';
  const parts = [];
  for (const { m, p, used } of segs) {
    const immune = Boolean(m.quotaImmune);
    const quota = Number(p.memberQuotaPct);
    const hasQuota = !immune && Number.isFinite(quota) && quota >= 0;
    const over = hasQuota && used > quota ? used - quota : 0;
    const base = used - over;
    const locked = Boolean(m.lock && m.lock.locked && m.lock.source !== 'manual' && Array.isArray(m.lock.lockedPools) && m.lock.lockedPools.includes(key));
    const shareTxt = immune ? (zh ? '（主号，不设份额）' : ' (owner, no share)') : hasQuota ? (zh ? '（份额 ' + quota + '%）' : ' (share ' + quota + '%)') : '';
    const detail = [];
    if (Number(p.memberTokens) > 0) detail.push(fmtTok(p.memberTokens) + ' tokens');
    if (Number(p.memberSteps) > 0) detail.push(p.memberSteps + (zh ? ' 轮' : ' steps'));
    if (Number(p.memberUsd) > 0) detail.push((zh ? '参考 ' : 'est. ') + fmtUsd(p.memberUsd));
    const overTxt = over > 0
      ? (zh ? '，超出 ' : ', over by ') + fmtTankPct(over) + (locked ? (zh ? '，已自动锁定，周额度重置后解除' : '; auto-locked until the weekly reset') : '')
      : '';
    // Part of it used by whoever handed this member the seat this week (车位转让).
    const inh = Math.min(used, Math.max(0, Number(p.inherited && p.inherited.pct) || 0));
    const inhNames = p.inherited && Array.isArray(p.inherited.from) ? p.inherited.from.join(zh ? '、' : ', ') : '';
    const inhTxt = inh > 0 ? (zh ? '，其中 ' + inhNames + '（已下车）用掉 ' : '; ' + inhNames + ' (left) used ') + fmtTankPct(inh) : '';
    const tip = m.name + ' · ' + famLabel + (zh ? ' 用掉主号周池 ' : ' used ') + fmtTankPct(used) + (zh ? '' : ' of the weekly pool') + shareTxt + inhTxt + overTxt + (detail.length ? ' · ' + detail.join(' · ') : '');
    // One segment per member, as wide as all they used, with one label across it: a lighter part for what the
    // predecessor used, their colour up to the share, red past it. (Separate segments read as one number on top of
    // another, as if the red part came on top of the figure in the first.)
    const inhBase = Math.min(inh, base);
    const bands = [];
    if (inhBase > 0) bands.push([inhBase, 'color-mix(in srgb, ' + m.color + ' 50%, transparent)']);
    if (base - inhBase > 0) bands.push([base - inhBase, m.color]);
    if (over > 0) bands.push([over, 'var(--danger)']);
    let fill = bands.length ? bands[0][1] : m.color;
    if (bands.length > 1) {
      let acc = 0;
      fill = 'linear-gradient(90deg, ' + bands.map(([w, c], i) => {
        const from = acc;
        acc += w;
        return c + ' ' + (i === 0 ? '0' : (from / used * 100).toFixed(2) + '%') + ' ' + (i === bands.length - 1 ? '100%' : (acc / used * 100).toFixed(2) + '%');
      }).join(', ') + ')';
    }
    const extra = [];
    if (inh > 0) extra.push((zh ? '含 ' : 'incl. ') + inhNames + ' ' + fmtTankPct(inh));
    if (over > 0) extra.push(base > 0 ? (zh ? '超出 ' : 'over ') + fmtTankPct(over) : (zh ? '未分配份额' : 'no share'));
    const lockIco = over > 0 && locked ? poolTankLockSvg : '';
    const full = lockIco + esc(m.name + ' ' + fmtTankPct(used) + (extra.length ? ' · ' + extra.join(' · ') : ''));
    parts.push(seg(over > 0 ? ' is-over' : '', used, fill, m.id, tip, full, lockIco + esc(fmtTankPct(used))));
  }
  if (unmatched > 0) {
    const tip = zh ? '主号读数里已经用掉、但没有车友上报对应用量的部分，不算到任何人头上' : 'Used per the master account but reported by nobody; charged to nobody';
    parts.push(seg(' is-unmatched', unmatched, '', '', tip, esc((zh ? '没人上报 ' : 'unreported ') + fmtTankPct(unmatched)), esc(fmtTankPct(unmatched))));
  }
  const restTip = famLabel + (zh ? ' 本周还剩 ' : ' left this week: ') + fmtTankPct(rest) + (resetInMs ? (zh ? '，' + fmtResetCountdown(resetInMs) + ' 后重置' : ', resets in ' + fmtResetCountdown(resetInMs)) : '');
  const restHtml = rest > 0
    ? '<div class="tank-rest" title="' + esc(restTip) + '"><span class="tank-txt tank-full">' + esc((zh ? '剩 ' : 'left ') + fmtTankPct(rest)) + '</span></div>'
    : '';
  return {
    pending,
    html: '<div class="pool-tank-row"><span class="pool-tank-lab">' + famLabelHtml(famLabel) + '</span>' +
      '<div class="pool-tank" aria-label="' + esc(restTip) + '">' + parts.join('') + restHtml + '</div></div>',
  };
}
const poolTankLockSvg = '<svg class="tank-lock" width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

// Only the Gemini pool is drawn here (owner, 2026-12-17); the Claude pool stays in each member's row.
const POOL_TANK_KEYS = [['gemini', 'Gemini']];
function renderPoolTanks(d) {
  if (!d || !d.summary || d.summary.quotaMode !== 'subscription') return null;
  const rows = POOL_TANK_KEYS.map(([key, fam]) => poolTankRow(d, key, fam)).filter(Boolean);
  if (!rows.length) return null;
  const zh = lang === 'zh';
  const shares = new Set();
  for (const m of d.members || []) {
    if (m.quotaImmune) continue;
    for (const [key] of POOL_TANK_KEYS) {
      const p = m.subscriptionUsage && m.subscriptionUsage[key];
      if (p && p.available && Number(p.memberQuotaPct) > 0) shares.add(Number(p.memberQuotaPct));
    }
  }
  const share = shares.size === 1 ? [...shares][0] : null;
  const pending = Math.max(...rows.map((r) => r.pending));
  const caption = (zh
    ? '本周额度去向 · 整条 = 主号这一周的额度' + (share !== null ? '，每人份额 ' + share + '%' : '') + '，超出份额的部分标红'
    : 'Weekly quota · the bar is one week of the master account' + (share !== null ? ', ' + share + '% share each' : '') + '; red is over share') +
    (pending ? (zh ? ' · ' + pending + ' 人待核对' : ' · ' + pending + ' pending') : '');
  return { body: rows.map((r) => r.html).join(''), caption: '<span>' + esc(caption) + '</span>' };
}

// Labels inside the tank segments: the full one when it fits, else just the number, else none (hover still tells).
function fitTankLabels() {
  const root = document.getElementById('shareRibbon');
  if (!root) return;
  root.querySelectorAll('.tank-seg, .tank-rest').forEach((el) => {
    el.classList.remove('fit-short', 'fit-none');
    const room = el.clientWidth - 8;
    const full = el.querySelector('.tank-full');
    if (!full || full.offsetWidth <= room) return;
    const short = el.querySelector('.tank-short');
    if (short) {
      el.classList.add('fit-short');
      if (short.offsetWidth <= room) return;
      el.classList.remove('fit-short');
    }
    el.classList.add('fit-none');
  });
}
let tankFitFrame = 0;
window.addEventListener('resize', () => {
  if (tankFitFrame) return;
  tankFitFrame = requestAnimationFrame(() => {
    tankFitFrame = 0;
    fitTankLabels();
  });
}, { passive: true });

function getSortedMembers(members) {
  const arr = (members || []).slice();
  const dir = sortDir === 'asc' ? 1 : -1;
  arr.sort((a, b) => {
    const ownerA = isOwnerRow(a);
    const ownerB = isOwnerRow(b);
    if (ownerA !== ownerB) return ownerA ? 1 : -1;
    let va = 0;
    let vb = 0;
    if (sortKey === 'cap') {
      va = Number(a.quotaUsedPct) || 0;
      vb = Number(b.quotaUsedPct) || 0;
    } else if (sortKey === 'tokens') {
      va = Number(a.usedTokens) || 0;
      vb = Number(b.usedTokens) || 0;
    } else if (sortKey === 'active') {
      va = Number(a.lastSeenAt) || 0;
      vb = Number(b.lastSeenAt) || 0;
    } else {
      va = Number(a.usedUsd) || 0;
      vb = Number(b.usedUsd) || 0;
    }
    if (va !== vb) return (va - vb) * dir;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  return arr;
}

function syncSortHeaders() {
  document.querySelectorAll('#memberTableHead th.sortable').forEach((th) => {
    const k = th.getAttribute('data-sort');
    const isAct = k === sortKey;
    th.classList.toggle('active-sort', isAct);
    const ind = th.querySelector('.sort-ind');
    if (ind) ind.textContent = isAct ? (sortDir === 'asc' ? '↑' : '↓') : '';
  });
}

function renderMemberRows(d) {
  if (renderHomePeople(d)) return; // our boards: script-home.mjs
  syncSortHeaders();
  const tbody = document.getElementById('memberRows');
  const ribbonStrip = document.getElementById('ribbonStrip');
  const hasPlanSplit = Number(d.rules?.monthlyPlanCost || 0) > 0;
  const planCur = d.rules?.monthlyPlanCurrency || 'USD';
  const estTip = lang === 'zh' ? '未知新模型枚举，按保守参考单价估算' : 'Fallback model pricing';

  if (!d.members || d.members.length === 0) {
    if (ribbonStrip) ribbonStrip.style.display = 'none';
    tbody.innerHTML =
      '<tr><td colspan="5" style="border-bottom:none;padding:0">' +
      '<div class="empty-pane">' +
        '<h3>' + esc(lang === 'zh' ? '3 步开启你的 Google 家庭组透明看板' : 'Set up your Google Family Group board in 3 steps') + '</h3>' +
        '<ol class="empty-steps">' +
          '<li>1. ' + esc(lang === 'zh' ? '点击右上角或下方「家庭组管理」，输入管理员密钥解锁控制台' : 'Click Manage family and unlock with AGY_FAMILY_ADMIN_KEY') + '</li>' +
          '<li>2. ' + esc(lang === 'zh' ? '添加家庭成员（最多 6 人：1 位管理员 + 5 位成员，配额比例留空自动均分）' : 'Add up to 6 members (leave quota blank for automatic equal split)') + '</li>' +
          '<li>3. ' + esc(lang === 'zh' ? '复制一行接入命令发给成员，粘贴执行后 IDE 与 CLI 自动同步并启用 /family' : 'Send each member their 1-line command to sync IDE & CLI automatically') + '</li>' +
        '</ol>' +
        '<div class="empty-code mono">npm i -g --allow-remote=all ' + esc(location.origin) + '/dl/agy-family.tgz &amp;&amp; agy-family join "agyfam://join?d=..."</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="btn btn-primary" id="emptyOpenAdminBtn">' + esc(lang === 'zh' ? '打开家庭组管理，添加成员' : 'Open Family Manager') + '</button>' +
          '<button class="btn" id="emptyOpenGuideBtn">' + esc(t('guideBtn')) + '</button>' +
        '</div>' +
      '</div></td></tr>';
    document.getElementById('emptyOpenAdminBtn')?.addEventListener('click', () => document.getElementById('adminBtn').click());
    document.getElementById('emptyOpenGuideBtn')?.addEventListener('click', () => document.getElementById('guideBtn').click());
    return;
  }

  // Back to the stylesheet's display (block, or flex for the pool tanks), not an inline one.
  if (ribbonStrip) ribbonStrip.style.display = '';
  const triSvg = '<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor"><path d="M3 1.8L7.8 5L3 8.2V1.8Z"/></svg>';
  const sorted = getSortedMembers(d.members);
  const isPoolMode = d.summary?.quotaMode === 'pool';
  const isSubMode = d.summary?.quotaMode === 'subscription';
  const isLowSample = Boolean(d.summary?.isLowSampleRelative);
  const memberCount = Number(d.summary?.memberCount) || sorted.length || 1;
  const prevExpandedHtml = expandedMemberId
    ? (document.getElementById('detail-cell-' + expandedMemberId)?.innerHTML || '')
    : '';

  const poolLockSvg = '<svg class="meter-lock-ico" width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  // lockTip: this pool is auto-locked for the member; the bar then says "已锁" (with the lock's explanation on hover)
  // instead of a separate red tag beside the name.
  const renderSubPoolBar = (famLabel, poolObj, immune, lockTip = '') => {
    if (!poolObj || !poolObj.available) return '';
    if (immune) {
      // The owner: the amount only, no colour and no verdict.
      const used = Number(poolObj.memberPoolPct) || 0;
      return '<div class="meter-pool-row">' +
        '<div class="meter-pool-top"><span class="meter-fam">' + famLabelHtml(famLabel) + '</span><span class="meter-val-wrap"><span class="meter-val mono ' + (used <= 0 ? 'zero' : 'plain') + '">' + used + '%</span></span></div>' +
        '<div class="meter-track is-compact"><div class="meter-fill plain" style="width:' + Math.min(100, used) + '%"></div></div>' +
      '</div>';
    }
    if (poolObj.status === 'pending') {
      return '<div class="meter-pool-row">' +
        '<div class="meter-pool-top"><span class="meter-fam">' + famLabelHtml(famLabel) + '</span><span class="meter-val zero">' + esc(lang === 'zh' ? '待核对' : 'Pending') + '</span></div>' +
        '<div class="meter-track is-compact"><div class="meter-fill ok" style="width:0%"></div></div>' +
      '</div>';
    }
    const val = Number(poolObj.memberPoolPct) || 0;
    const rel = Number(poolObj.quotaUsedPct) || 0;
    const pSt = poolObj.status || 'ok';
    const valCls = val <= 0 ? 'zero' : pSt;
    const fillW = val <= 0 ? 0 : Math.min(100, rel);
    let valTag = '';
    if (lockTip) {
      valTag = '<span class="meter-val-tag over" title="' + esc(lockTip) + '">' + poolLockSvg + esc(lang === 'zh' ? '已锁' : 'locked') + '</span>';
    } else if (pSt === 'over') {
      valTag = '<span class="meter-val-tag over">' + esc(lang === 'zh' ? '超额' : 'over') + '</span>';
    } else if (rel >= 100) {
      valTag = '<span class="meter-val-tag warn">' + esc(lang === 'zh' ? '已满额' : 'full') + '</span>';
    } else if (pSt === 'warn') {
      valTag = '<span class="meter-val-tag warn">' + esc(lang === 'zh' ? '接近' : 'near') + '</span>';
    }
    return '<div class="meter-pool-row">' +
      '<div class="meter-pool-top"><span class="meter-fam">' + famLabelHtml(famLabel) + '</span><span class="meter-val-wrap"><span class="meter-val mono ' + esc(valCls) + '">' + val + '%</span>' + valTag + '</span></div>' +
      '<div class="meter-track is-compact"><div class="meter-fill ' + esc(pSt) + '" style="width:' + fillW + '%"></div></div>' +
    '</div>';
  };

  tbody.innerHTML = sorted.map((m) => {
    // The owner is immune: usage is shown, but without a limit, a colour or an "over" mark.
    const immune = Boolean(m.quotaImmune);
    const rawQStatus = immune ? 'ok' : (m.quotaStatus || 'ok');
    const qPct = m.quotaPct ?? 100;
    const isZeroQuota = qPct === 0 && !m.isAutoQuota && !immune;
    const qStatus = isLowSample && !isPoolMode && !isSubMode && !isZeroQuota ? 'ok' : rawQStatus;
    const immuneCapTxt = ownerShareLabel(qPct);
    const qUsed = Number(m.quotaUsedPct) || 0;
    const pUsed = Number(m.poolUsedPct) || 0;
    const overDiff = Math.round(Math.max(0, pUsed - qPct) * 10) / 10;
    const overMultiple = qPct > 0 ? Math.round((pUsed / qPct) * 10) / 10 : 0;
    const barW = immune
      ? Math.min(100, (isPoolMode || isSubMode) ? pUsed : (m.usedUsd > 0 ? m.sharePct : 0))
      : isZeroQuota
      ? (qStatus === 'over' ? 100 : 0)
      : memberCount <= 1 && !isPoolMode && !isSubMode
        ? (m.usedUsd > 0 ? 100 : 0)
        : (isPoolMode || isSubMode)
          ? Math.min(100, qUsed)
          : Math.min(100, m.usedUsd > 0 ? m.sharePct : 0);
    const isExpanded = expandedMemberId === m.id;
    const isMe = Boolean(myMemberId && m.id === myMemberId);
    const roleTag = m.role === 'manager' ? '<span class="ntag ntag-gray">' + esc(t('roleManagerShort')) + '</span>' : '';
    // Took over someone's seat lately (车位转让): their week's usage counts against this seat.
    const seatFrom = Array.isArray(m.seatFrom) && m.seatFrom.length ? m.seatFrom[0] : null;
    const seatTag = seatFrom
      ? '<span class="ntag ntag-gray" title="' + esc(lang === 'zh'
          ? seatFrom.name + ' 下车后车位转给 ' + m.name + '（' + fmtAgo(seatFrom.leftAt) + '）：' + seatFrom.name + ' 本周已用的额度算在这个车位上'
          : seatFrom.name + ' handed this seat to ' + m.name + ' (' + fmtAgo(seatFrom.leftAt) + '): what they used this week counts against it') + '">' +
          esc((lang === 'zh' ? '接替 ' : 'took over from ') + seatFrom.name) + '</span>'
      : '';
    const meTag = isMe ? '<span class="ntag ntag-me">' + (lang === 'zh' ? '我' : 'You') + '</span>' : '';
    const su = isSubMode ? (m.subscriptionUsage || null) : null;
    const gPool = su?.gemini?.available ? su.gemini : null;
    const tpPool = su?.thirdParty?.available ? su.thirdParty : null;
    // A pool still being reconciled shows its own 待核对 bar; the other pool's bar stays (a new board's first member
    // had no bar at all while one pool was pending).
    const hasDualPools = Boolean(isSubMode && !(isZeroQuota && qStatus !== 'over') && (gPool || tpPool));
    const overTagLabel = isZeroQuota
      ? t('over')
      : (isSubMode || isPoolMode) && overMultiple >= 1.5
        ? (lang === 'zh' ? '超出 ' + overMultiple + '×' : 'Over ' + overMultiple + '×')
        : t('over');
    const overTagTip = isZeroQuota && qStatus === 'over'
      ? (isSubMode || isPoolMode
          ? (lang === 'zh' ? '未分配 Antigravity 额度（0%），但已消耗总池 ' + pUsed + '%' : '0% share assigned (web-only), but used ' + pUsed + '% of pool')
          : (lang === 'zh' ? '未分配 Antigravity 额度（0%），但已产生 ' + m.sharePct + '% 组内用量' : '0% share assigned (web-only), but used ' + m.sharePct + '%'))
      : (isSubMode || isPoolMode) && overDiff > 0
        ? (lang === 'zh'
            ? '已消耗总池 ' + pUsed + '%，超出个人限额 ' + qPct + '%（+' + overDiff + '%）'
            : 'Used ' + pUsed + '% of pool vs ' + qPct + '% limit (+' + overDiff + '%)')
        : '';
    let statusTag = '';
    if (immune) {
      statusTag = '';
    } else if (hasDualPools) {
      // The pool bars already say 接近 / 已满额 / 超额 per pool, so the name row carries no pill for it.
    } else {
      statusTag = qStatus === 'over'
        ? '<span class="ntag ntag-over"' + (overTagTip ? ' title="' + esc(overTagTip) + '"' : '') + '>' + esc(overTagLabel) + '</span>'
        : qStatus === 'warn'
          ? '<span class="ntag ntag-warn">' + esc(t('warn')) + '</span>'
          : '';
    }
    const integrityTag = m.integrityFlags7d > 0
      ? '<span class="ntag ntag-over" title="' + esc(lang === 'zh' ? '近 7 天检测到 ' + m.integrityFlags7d + ' 条异常风险记录，点击该行展开查看具体说明' : m.integrityFlags7d + ' risk event(s) detected in the past 7 days — click row for details') + '">' + (lang === 'zh' ? '风险 ' : 'Risk ') + m.integrityFlags7d + '</span>'
      : '';
    const lockedPoolKeys = hasDualPools && m.lock?.locked && m.lock.source !== 'manual' && Array.isArray(m.lock.lockedPools)
      ? m.lock.lockedPools.filter((k) => (k === 'gemini' && gPool) || (k === 'thirdParty' && tpPool))
      : [];
    const poolLockTip = (fam) => lang === 'zh'
      ? fam + ' 超出个人份额，已自动锁定，周额度重置后自动解除（另一个池不受影响）'
      : fam + ' is over the personal share and auto-locked until the weekly reset (the other pool is unaffected)';
    const lockTag = lockedPoolKeys.length ? '' : renderMemberLockTag(m.lock);
    // Account state is a small icon beside the email on Row 2 (✓ family / ✗ other account / dashed ○ pending), not a pill on Row 1.

    const quotaSuffix = isZeroQuota
      ? (lang === 'zh' ? ' (不分配)' : ' (none)')
      : (m.isAutoQuota ? '' : (lang === 'zh' ? ' (指定)' : ' (pin)'));
    let meterLeft = '';
    let meterRight = '';
    let meterTip = '';
    if (qStatus === 'pending') {
      meterLeft = '<span class="meter-pct">' + (lang === 'zh' ? '个人份额待核对' : 'Personal share pending') + '</span>';
      meterRight = '<span class="meter-cap mono">' + (lang === 'zh' ? '分配 ' : 'Limit ') + qPct + '%</span>';
    } else if (isZeroQuota) {
      if (qStatus === 'over') {
        const usedLbl = isSubMode
          ? (lang === 'zh' ? '估算 ' : 'Est. ') + pUsed + '%'
          : isPoolMode
            ? (lang === 'zh' ? '已用 ' : 'Used ') + pUsed + '%'
            : (lang === 'zh' ? '占 ' : 'Share ') + fmtPct(m.sharePct, m.usedUsd);
        meterLeft = '<span class="meter-pct mono over">' + esc(usedLbl) + '</span>';
        meterRight = '<span class="meter-cap mono">' + esc(lang === 'zh' ? '限额 0%' : 'Limit 0%') + esc(quotaSuffix) + '</span>';
        meterTip = isSubMode || isPoolMode
          ? (lang === 'zh' ? '未分配 Antigravity 额度（0%），但已消耗总池 ' + pUsed + '%' : 'Assigned 0% share (web-only), but consumed ' + pUsed + '% of pool')
          : (lang === 'zh' ? '未分配 Antigravity 额度（0%），但已产生 ' + m.sharePct + '% 组内用量' : 'Assigned 0% share (web-only), but accounted for ' + m.sharePct + '% of usage');
      } else {
        meterLeft = '<span class="meter-pct" style="color:var(--muted)">' + esc(lang === 'zh' ? '不分配额度' : 'No pool share') + '</span>';
        meterRight = '<span class="meter-cap mono">' + esc(lang === 'zh' ? '0% · 仅网页端' : '0% · web-only') + '</span>';
        meterTip = lang === 'zh'
          ? '仅享受网页端额度，未分配 Antigravity 共享额度（0%）；若产生 Antigravity 消耗将自动标红超额'
          : 'Web-only member with 0% Antigravity share; any Antigravity usage flags over-quota';
      }
    } else if (isSubMode) {
      meterLeft = '<span class="meter-pct mono ' + esc(qStatus) + '">' + (lang === 'zh' ? '估算 ' : 'Est. ') + pUsed + '%</span>';
      meterRight = '<span class="meter-cap mono">' + (lang === 'zh' ? '限额 ' : 'Limit ') + qPct + '%' + esc(quotaSuffix) + '</span>';
      const su = m.subscriptionUsage || null;
      const tipLines = [];
      if (su?.gemini?.available) {
        const gPool = Number(su.gemini.memberPoolPct) || 0;
        const gOver = Math.round(Math.max(0, gPool - qPct) * 10) / 10;
        const gMult = qPct > 0 ? Math.round((gPool / qPct) * 10) / 10 : 0;
        tipLines.push(
          (lang === 'zh' ? 'Gemini 周池：已用总池 ' : 'Gemini wk: ') +
            gPool + '% / ' + qPct + '%' +
            (gOver > 0
              ? (lang === 'zh' ? '（超额 +' + gOver + '%，' + (gMult >= 1.5 ? gMult + ' 倍' : (su.gemini.quotaUsedPct || 0) + '%') + '）' : ' (over +' + gOver + '%)')
              : ' (' + (lang === 'zh' ? '达个人限额 ' : '') + (su.gemini.quotaUsedPct || 0) + '%)'),
        );
      }
      if (su?.thirdParty?.available) {
        const tpPool = Number(su.thirdParty.memberPoolPct) || 0;
        const tpOver = Math.round(Math.max(0, tpPool - qPct) * 10) / 10;
        const tpMult = qPct > 0 ? Math.round((tpPool / qPct) * 10) / 10 : 0;
        tipLines.push(
          (lang === 'zh' ? 'Claude 周池：已用总池 ' : 'Claude wk: ') +
            tpPool + '% / ' + qPct + '%' +
            (tpOver > 0
              ? (lang === 'zh' ? '（超额 +' + tpOver + '%，' + (tpMult >= 1.5 ? tpMult + ' 倍' : (su.thirdParty.quotaUsedPct || 0) + '%') + '）' : ' (over +' + tpOver + '%)')
              : ' (' + (lang === 'zh' ? '达个人限额 ' : '') + (su.thirdParty.quotaUsedPct || 0) + '%)'),
        );
      }
      if (m.quotaProvisional) {
        const provNames = Array.isArray(su?.pendingMembers) ? su.pendingMembers.filter(Boolean).join(lang === 'zh' ? '、' : ', ') : '';
        tipLines.push(provNames
          ? (lang === 'zh' ? '等待 ' + provNames + ' 同步至最新观测，当前按已上报用量估算' : 'Awaiting ' + provNames + ' to sync; estimated from reported usage')
          : (lang === 'zh' ? '部分成员设备尚未同步至最新观测，当前按已上报用量估算' : 'Estimated from currently reported usage; awaiting remaining device syncs'));
      }
      tipLines.push(lang === 'zh' ? '主号周额度重置后限额自动归零，历史用量保留' : 'Limits auto-reset with weekly quota; usage history is kept');
      meterTip = tipLines.join(' · ');
    } else if (isPoolMode) {
      meterLeft = '<span class="meter-pct mono ' + esc(qStatus) + '">' + (lang === 'zh' ? '已用 ' : 'Used ') + pUsed + '%</span>';
      meterRight = '<span class="meter-cap mono">' + (lang === 'zh' ? '限额 ' : 'Limit ') + qPct + '%' + esc(quotaSuffix) + '</span>';
      meterTip = overDiff > 0
        ? (lang === 'zh' ? '已消耗总池 ' + pUsed + '% / 限额 ' + qPct + '%（超额 +' + overDiff + '%）' : 'Used ' + pUsed + '% of pool / ' + qPct + '% limit (+' + overDiff + '%)')
        : (lang === 'zh' ? '已消耗总池 ' + pUsed + '% / 限额 ' + qPct + '%（达个人限额 ' + qUsed + '%）' : 'Used ' + pUsed + '% of pool / ' + qPct + '% limit (' + qUsed + '%)');
    } else if (memberCount <= 1) {
      // Alone on the board so far: a share the owner set (50% while the second seat is still empty) is what they
      // get, not the whole pool.
      const pinnedShare = !m.isAutoQuota && qPct > 0 && qPct < 100;
      meterLeft = '<span class="meter-pct mono" style="color:var(--good)">' + (lang === 'zh' ? '份额 ' : 'Share ') + (pinnedShare ? qPct : 100) + '%</span>';
      meterRight = '<span class="meter-cap">' + (pinnedShare
        ? (lang === 'zh' ? '其余 ' + (Math.round((100 - qPct) * 10) / 10) + '% 待分配' : (Math.round((100 - qPct) * 10) / 10) + '% unassigned')
        : (lang === 'zh' ? '单成员独享' : 'Solo')) + '</span>';
    } else {
      meterLeft = '<span class="meter-pct mono ' + esc(qStatus) + '">' + (m.usedUsd > 0 ? (lang === 'zh' ? '占 ' : 'Share ') + fmtPct(m.sharePct, m.usedUsd) : '0%') + '</span>';
      meterRight = '<span class="meter-cap mono">' + (lang === 'zh' ? '目标 ' : 'Target ') + qPct + '%' + esc(quotaSuffix) + '</span>';
      if (m.usedUsd > 0) {
        meterTip = lang === 'zh'
          ? '占全组 ' + m.sharePct + '% / 目标份额 ' + qPct + '%（约为目标的 ' + qUsed + '%）'
          : m.sharePct + '% of group vs ' + qPct + '% target (' + qUsed + '% of target)';
      }
    }

    if (immune) {
      const usedLbl = isSubMode
        ? (lang === 'zh' ? '估算 ' : 'Est. ') + pUsed + '%'
        : isPoolMode
          ? (lang === 'zh' ? '已用 ' : 'Used ') + pUsed + '%'
          : (m.usedUsd > 0 ? (lang === 'zh' ? '占 ' : 'Share ') + fmtPct(m.sharePct, m.usedUsd) : '0%');
      meterLeft = '<span class="meter-pct mono">' + esc(usedLbl) + '</span>';
      meterRight = '<span class="meter-cap mono">' + esc(immuneCapTxt) + '</span>';
      meterTip = ownerShareNote(qPct);
    }

    const topMod = m.topModels && m.topModels[0];
    const primaryModel = topMod
      ? esc(topMod.model) +
        (topMod.sharePct !== undefined && m.topModels.length > 1 ? ' <span class="mono" style="color:var(--muted);font-weight:400">' + topMod.sharePct + '%</span>' : '') +
        (topMod.isEstimated ? ' <span class="ntag ntag-gray" title="' + esc(estTip) + '">est</span>' : '')
      : '<span style="color:var(--muted)">—</span>';

    const clientParts = sourceParts(m.sources);
    const fallbackClient = m.lastClientKind === 'extension'
      ? (lang === 'zh' ? '桌面扩展' : 'Desktop IDE')
      : m.lastClientKind === 'cli' ? 'CLI' : '—';
    const clientSub = clientParts.length ? clientParts.join(' / ') : fallbackClient;

    const subParts = [];
    if (hasDualPools) {
      const gVal = gPool && gPool.status !== 'pending' ? (Number(gPool.memberPoolPct) || 0) : 0;
      const cVal = tpPool && tpPool.status !== 'pending' ? (Number(tpPool.memberPoolPct) || 0) : 0;
      if (gVal > 0) subParts.push('<span class="fam-split" title="Gemini">' + famIcon('Gemini') + gVal + '%</span>');
      if (cVal > 0) subParts.push('<span class="fam-split" title="Claude">' + famIcon('Claude') + cVal + '%</span>');
    } else if (isSubMode && (m.poolUsedPct || 0) > 0) {
      subParts.push(esc((lang === 'zh' ? '占周池 ' : 'wk pool ') + (m.poolUsedPct || 0) + '%'));
    } else if (isPoolMode && m.usedUsd > 0) {
      subParts.push(esc((lang === 'zh' ? '总池 ' : 'pool ') + (m.poolUsedPct || 0) + '%'));
    }
    if (hasPlanSplit && m.usedUsd > 0) subParts.push(esc((lang === 'zh' ? '分摊 ' : 'split ') + fmtMoney(m.estPlanSplit, planCur)));
    subParts.push(esc((lang === 'zh' ? '参考 ' : 'ref ') + fmtUsd(m.usedUsd)));

    const verifiedCheckSvg = '<span class="acct-check-ico" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M5.2 8.2L7.1 10.1L11 6.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
    const verifiedTip = lang === 'zh' ? 'SHA-256 指纹已核验为家庭组绑定邮箱' : 'Verified Google Family email SHA-256';
    const mismatchSvg = '<span class="acct-check-ico is-bad" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span>';
    const mismatchTip = lang === 'zh' ? '当前登录的不是家庭组号，这段时间的用量不计入额度' : 'Signed in to a non-family Google account; usage not counted';
    const pendingSvg = '<span class="acct-check-ico is-pending" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.4 2"/></svg></span>';
    const pendingTip = lang === 'zh' ? '已绑定邮箱指纹，等待客户端下次同步核验' : 'Email bound; awaiting next client sync';
    const acctIco = m.accountStatus === 'verified' ? verifiedCheckSvg : m.accountStatus === 'mismatch' ? mismatchSvg : m.accountStatus === 'unknown' ? pendingSvg : '';
    const acctTip = m.accountStatus === 'verified' ? verifiedTip : m.accountStatus === 'mismatch' ? mismatchTip : m.accountStatus === 'unknown' ? pendingTip : '';
    // Account state only, no email: the display names already are the email prefixes, so a masked address hid nothing.
    const acctLabel = m.accountStatus === 'verified' ? (lang === 'zh' ? '家庭号' : 'Family acct')
      : m.accountStatus === 'mismatch' ? (lang === 'zh' ? '非家庭号' : 'Other acct')
      : m.accountStatus === 'unknown' ? (lang === 'zh' ? '待确认' : 'Pending') : '';
    const acctStateCls = m.accountStatus === 'verified' ? 'is-good' : m.accountStatus === 'mismatch' ? 'is-bad' : 'is-pending';
    const emailRowItem = acctIco && acctLabel
      ? '<span class="member-email-item acct-state ' + acctStateCls + '" title="' + esc(acctTip) + '">' + acctIco + '<span>' + esc(acctLabel) + '</span></span>'
      : '';
    const curServerVer = d.serverVersion || boardServerVersion || adminServerVersion || '';
    // Family branch: say whether this member's devices are on the family build; fall back to the plain version tag.
    let clientVerTag = '';
    try { clientVerTag = renderClientStateTag(m, d); } catch {}
    if (!clientVerTag) clientVerTag = renderClientVersionTag(m.lastClientKind, m.lastClientVersion, curServerVer, { showUnknown: Boolean(m.lastSeenAt) });

    const fmtDevDate = (ms) => {
      if (!ms || !Number.isFinite(Number(ms))) return '';
      const dt = new Date(Number(ms));
      return (dt.getMonth() + 1) + '/' + dt.getDate() + ' ' + String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0');
    };
    const recentDevs = Array.isArray(m.recentDevices) ? m.recentDevices : [];
    const devTipLines = [];
    if (m.lastDeviceTag) {
      const firstTxt = m.lastDeviceFirstSeenAt ? (lang === 'zh' ? ' · 首次出现 ' : ' · first seen ') + fmtDevDate(m.lastDeviceFirstSeenAt) : '';
      devTipLines.push((lang === 'zh' ? '当前设备 ' : 'Current device ') + m.lastDeviceTag + (m.lastPlatform ? ' (' + m.lastPlatform + ')' : '') + firstTxt);
    }
    if (recentDevs.length > 1) {
      const listTxt = recentDevs
        .map((rd) => rd.tag + (rd.platform ? ' ' + rd.platform : '') + (rd.lastSeenAt ? ' · ' + fmtAgo(rd.lastSeenAt) : ''))
        .join(' / ');
      devTipLines.push((lang === 'zh' ? '已登记 ' + (m.deviceCount || recentDevs.length) + ' 台：' : (m.deviceCount || recentDevs.length) + ' devices: ') + listTxt);
    } else if (m.deviceCount === 1 && m.lastDeviceTag) {
      devTipLines.push(lang === 'zh' ? '仅检测到 1 台已登记设备，换设备后会变更新的设备尾号并提示' : '1 registered device; switching machines updates the device tag');
    }
    const devRowTip = devTipLines.join(' | ');

    const devRowParts = [];
    if (m.lastDeviceTag) {
      devRowParts.push('<span class="dev-tag-chip mono" title="' + esc(devRowTip) + '">' + esc(m.lastDeviceTag) + '</span>');
    }
    if (m.lastPlatform) {
      devRowParts.push('<span class="member-dev-plat mono">' + esc(m.lastPlatform) + '</span>');
    }
    if (m.isNewDevice) {
      devRowParts.push(
        '<span class="ntag ntag-warn" title="' +
          esc(lang === 'zh' ? '24 小时内检测到新的同步设备（' + (m.lastDeviceTag || '') + '）' : 'New sync device seen within 24h (' + (m.lastDeviceTag || '') + ')') +
        '">' + (lang === 'zh' ? '新设备' : 'New dev') + '</span>',
      );
    }
    // Country or region only; the board shows no IP addresses.
    const geoLabel = regionName(m.lastCountry);
    if (geoLabel) devRowParts.push('<span class="member-dev-net">' + esc(geoLabel) + '</span>');
    if ((m.deviceCount || 0) >= 1) {
      devRowParts.push(
        '<span class="dev-cnt-chip mono" title="' + esc(devRowTip) + '">' +
          esc(m.deviceCount + (lang === 'zh' ? ' 台' : ' dev')) +
        '</span>',
      );
    }
    // Other devices of this member that are behind, named (the name tag speaks for the device in use only).
    let devLagChip = '';
    try { devLagChip = renderDeviceLagChip(m, d); } catch {}
    if (devLagChip) devRowParts.push(devLagChip);
    const devRowHtml = devRowParts.length
      ? '<div class="member-dev-row">' + devRowParts.join('') + '</div>'
      : '';

    const meterBoxInner = hasDualPools
      ? '<div class="meter-pool-head"><span>' + esc(lang === 'zh' ? '周池' : 'Weekly') + '</span><span class="mono">' + esc(immune ? immuneCapTxt : (lang === 'zh' ? '限额 ' : 'Limit ') + qPct + '%' + quotaSuffix) + '</span></div>' +
        '<div class="meter-pools">' + renderSubPoolBar('Gemini', gPool, immune, lockedPoolKeys.includes('gemini') ? poolLockTip('Gemini') : '') + renderSubPoolBar('Claude', tpPool, immune, lockedPoolKeys.includes('thirdParty') ? poolLockTip('Claude') : '') + '</div>'
      : '<div class="meter-top">' + meterLeft + meterRight + '</div>' +
        (qStatus === 'pending' ? '' : '<div class="meter-track"><div class="meter-fill ' + esc(immune ? 'plain' : qStatus) + '" style="width:' + barW + '%"></div></div>');

    const shareCellTip = lang === 'zh'
      ? '在当前窗口所有已上报成员中的占比，不代表共享池消耗'
      : 'Share of currently reported group usage, not shared pool consumption';
    const isZeroNeverSynced = isZeroQuota && !m.lastSeenAt;
    const presence = m.presence || (m.online ? 'online' : 'offline');
    const dotCls = presence === 'online' ? 'on' : presence === 'idle' ? 'idle' : 'off';
    const presenceLbl = presence === 'online' ? t('online') : presence === 'idle' ? t('idle') : t('offline');
    const onlineWinMin = Number(d.summary?.onlineWindowMinutes) || 15;
    const offlineAlertHrs = Number(d.settings?.offlineAlertHours) || 48;
    const presenceTip = presence === 'online'
      ? (lang === 'zh' ? '近 ' + onlineWinMin + ' 分钟内有同步' : 'Synced within ' + onlineWinMin + 'm')
      : presence === 'idle'
        ? (lang === 'zh' ? '超过 ' + onlineWinMin + ' 分钟无新对话（正常闲置，未达 ' + offlineAlertHrs + 'h 失联告警阈值）' : 'Idle over ' + onlineWinMin + 'm (within ' + offlineAlertHrs + 'h alert threshold)')
        : (lang === 'zh' ? '超过 ' + offlineAlertHrs + ' 小时未同步或尚未接入' : 'Silent over ' + offlineAlertHrs + 'h or never synced');
    const statusSubChunk = isZeroNeverSynced
      ? '<span class="meta-chunk" title="' + esc(lang === 'zh' ? '该成员未分配 Antigravity 额度（0%），未接入客户端时不阻断周池校准；接入后自动纳入离线与误用监测' : 'Assigned 0% Antigravity share; excluded from coverage while unconnected, and automatically monitored once connected') + '"><span class="live-dot idle"></span><span>' + esc(lang === 'zh' ? '0% · 未接入同步端' : '0% · Not connected') + '</span></span>'
      : '<span class="meta-chunk" title="' + esc(presenceTip) + '"><span class="live-dot ' + dotCls + '"></span><span>' + esc(presenceLbl) + ' ' + esc(fmtAgo(m.lastSeenAt)) + '</span></span>';
    let rowHtml = '<tr class="member-row' + (isMe ? ' is-me' : '') + (isExpanded ? ' is-expanded' : '') + '" data-member-id="' + esc(m.id) + '">' +
      '<td><div class="member-cell">' +
        '<span class="toggle-tri' + (isExpanded ? ' open' : '') + '">' + triSvg + '</span>' +
        '<div class="member-info">' +
          '<div class="member-name-row"><span class="dot" style="background:' + esc(m.color) + '"></span><span class="member-name">' + esc(m.name) + '</span>' + roleTag + seatTag + meTag + clientVerTag + lockTag + statusTag + integrityTag + '</div>' +
          '<div class="member-sub">' + statusSubChunk + emailRowItem + '</div>' +
          (m.updateDeviceCount ? '<span class="ntag ntag-warn">' + m.updateDeviceCount + (lang === 'zh' ? ' 台设备需要更新' : (m.updateDeviceCount === 1 ? ' device needs updating' : ' devices need updating')) + '</span>' : '') +
          devRowHtml +
        '</div>' +
      '</div></td>' +
      '<td><div class="meter-box" data-meter-mid="' + esc(m.id) + '">' + meterBoxInner + '</div></td>' +
      '<td class="c"><div class="spend-cell mono" title="' + esc(shareCellTip) + '">' + fmtPct(m.sharePct, m.usedUsd) + '</div><div class="sub-cell mono">' + subParts.map((p) => '<span class="nw">' + p + '</span>').join('') + '</div></td>' +
      '<td class="c"><div class="mono" style="font-weight:500">' + fmtTok(m.usedTokens) + '</div><div class="sub-cell mono"><span class="nw">' + m.steps + (lang === 'zh' ? ' 轮' : ' steps') + '</span>' + (m.cacheHitPct > 0 ? '<span class="nw">' + m.cacheHitPct + '% ' + (lang === 'zh' ? '缓存' : 'cache') + '</span>' : '') + '</div></td>' +
      '<td class="c"><div class="model-cell-main">' + primaryModel + '</div><div class="sub-cell mono">' + esc(clientSub) + '</div></td>' +
    '</tr>';
    if (isExpanded) {
      rowHtml += '<tr class="detail-row"><td colspan="5" id="detail-cell-' + esc(m.id) + '"></td></tr>';
    }
    return rowHtml;
  }).join('');
  if (expandedMemberId && prevExpandedHtml) {
    const newBox = document.getElementById('detail-cell-' + expandedMemberId);
    if (newBox) newBox.innerHTML = prevExpandedHtml;
  }
  if (typeof hideQuotaTip === 'function' && typeof activeQtipAnchor !== 'undefined' && activeQtipAnchor && !activeQtipAnchor.isConnected) {
    hideQuotaTip();
  }
}

function buildQuotaTipHtml(memberId) {
  const d = lastBoardData;
  if (!d || !Array.isArray(d.members)) return '';
  const m = d.members.find((x) => x.id === memberId);
  if (!m) return '';
  const s = d.summary || {};
  const isSubMode = s.quotaMode === 'subscription';
  const isPoolMode = s.quotaMode === 'pool';
  const qPct = m.quotaPct ?? 100;
  const immune = Boolean(m.quotaImmune);
  const isZeroQuota = qPct === 0 && !m.isAutoQuota && !immune;
  const qUsed = Number(m.quotaUsedPct) || 0;
  const pUsed = Number(m.poolUsedPct) || 0;
  const quotaSuffix = m.isAutoQuota
    ? (lang === 'zh' ? ' · 均分' : ' · auto')
    : isZeroQuota
      ? (lang === 'zh' ? ' · 仅网页端' : ' · web-only')
      : (lang === 'zh' ? ' · 指定' : ' · pinned');
  const su = isSubMode ? (m.subscriptionUsage || null) : null;
  const gPool = su?.gemini?.available ? su.gemini : null;
  const tpPool = su?.thirdParty?.available ? su.thirdParty : null;
  const hasDualPools = Boolean(isSubMode && !isZeroQuota && (gPool || tpPool));

  const titleTxt = isSubMode
    ? (lang === 'zh' ? '周池额度明细' : 'Weekly Quota Details')
    : isPoolMode
      ? (lang === 'zh' ? '共享池额度明细' : 'Shared Pool Details')
      : (lang === 'zh' ? '家庭份额明细' : 'Family Share Details');
  const capPillTxt = immune
    ? ownerShareLabel(qPct)
    : (lang === 'zh' ? '限额 ' : 'Limit ') + qPct + '%' + quotaSuffix;

  const renderTipPool = (name, poolObj) => {
    if (!poolObj || !poolObj.available) return '';
    const isPend = poolObj.status === 'pending';
    const val = isPend ? 0 : (Number(poolObj.memberPoolPct) || 0);
    const rel = isPend ? 0 : (Number(poolObj.quotaUsedPct) || 0);
    const overDiff = Math.round(Math.max(0, val - qPct) * 10) / 10;
    const st = isPend ? 'zero' : (poolObj.status || 'ok');
    const valCls = isPend || val <= 0 ? 'zero' : st;
    const fillW = isPend || val <= 0 ? 0 : Math.min(100, rel);
    let relCls = val > 0 ? st : '';
    let relTxt = '';
    if (isPend) {
      relTxt = lang === 'zh' ? '待同步' : 'Pending';
    } else if (st === 'over') {
      relTxt = lang === 'zh' ? '超额 +' + overDiff + '% · 个人 ' + rel + '%' : 'Over +' + overDiff + '% (' + rel + '%)';
    } else if (rel >= 100) {
      relCls = 'warn';
      relTxt = lang === 'zh' ? '已满额 100%' : 'Full 100%';
    } else if (st === 'warn') {
      relTxt = lang === 'zh' ? '个人限额 ' + rel + '%' : rel + '% of limit';
    } else if (val > 0) {
      relCls = 'ok';
      relTxt = lang === 'zh' ? '个人限额 ' + rel + '%' : rel + '% of limit';
    } else {
      relTxt = lang === 'zh' ? '未消耗' : 'Unused';
    }
    return '<div class="qtip-pool">' +
      '<div class="qtip-pool-top">' +
        '<span class="qtip-pool-name">' + famLabelHtml(name) + '</span>' +
        '<span class="qtip-pool-nums mono">' +
          '<span class="qtip-pool-val ' + esc(valCls) + '">' + (isPend ? '—' : val + '%') + '</span>' +
          '<span class="qtip-pool-lim">/ ' + qPct + '%</span>' +
          '<span class="qtip-pool-rel ' + esc(relCls) + '">' + esc(relTxt) + '</span>' +
        '</span>' +
      '</div>' +
      '<div class="qtip-track"><div class="qtip-fill ' + esc(st === 'zero' ? '' : st) + '" style="width:' + fillW + '%"></div></div>' +
    '</div>';
  };

  let bodyHtml = '';
  if (immune) {
    const parts = [];
    if (gPool) parts.push('Gemini ' + (Number(gPool.memberPoolPct) || 0) + '%');
    if (tpPool) parts.push('Claude ' + (Number(tpPool.memberPoolPct) || 0) + '%');
    const usedTxt = parts.length
      ? (lang === 'zh' ? '本轮占周池：' : 'Of the weekly pools: ') + parts.join(lang === 'zh' ? '，' : ', ') + (lang === 'zh' ? '。' : '. ')
      : (isPoolMode || isSubMode)
        ? (lang === 'zh' ? '已消耗总池 ' + pUsed + '%。' : 'Used ' + pUsed + '% of the pool. ')
        : (lang === 'zh' ? '占全组 ' + (m.sharePct || 0) + '%。' : (m.sharePct || 0) + '% of group usage. ');
    bodyHtml = '<div class="qtip-summary">' + esc(usedTxt + ownerShareNote(qPct)) + '</div>';
  } else if (isZeroQuota) {
    bodyHtml = '<div class="qtip-summary">' + esc(
      m.quotaStatus === 'over'
        ? (lang === 'zh'
            ? '未分配 Antigravity 额度（0% 仅网页端），但已产生总池 ' + pUsed + '% 消耗，已标红超额。'
            : 'Web-only member (0% share), but used ' + pUsed + '% of the shared pool.')
        : (lang === 'zh'
            ? '仅使用网页端，未分配 Antigravity 共享额度（0%）；若产生 Antigravity 消耗将自动标红超额。'
            : 'Web-only member with 0% Antigravity share; any Antigravity usage flags over-quota.'),
    ) + '</div>';
  } else if (hasDualPools) {
    bodyHtml = '<div class="qtip-pools">' + renderTipPool('Gemini', gPool) + renderTipPool('Claude', tpPool) + '</div>';
  } else if (isPoolMode || isSubMode) {
    const overD = Math.round(Math.max(0, pUsed - qPct) * 10) / 10;
    bodyHtml = '<div class="qtip-summary">' + esc(
      overD > 0
        ? (lang === 'zh' ? '已消耗总池 ' + pUsed + '% / 限额 ' + qPct + '%（超出 +' + overD + '%，个人限额 ' + qUsed + '%）。' : 'Used ' + pUsed + '% of pool vs ' + qPct + '% limit (+' + overD + '%).')
        : (lang === 'zh' ? '已消耗总池 ' + pUsed + '% / 限额 ' + qPct + '%（达个人限额 ' + qUsed + '%）。' : 'Used ' + pUsed + '% of pool vs ' + qPct + '% limit (' + qUsed + '%).'),
    ) + '</div>';
  } else {
    bodyHtml = '<div class="qtip-summary">' + esc(
      m.usedUsd > 0
        ? (lang === 'zh' ? '占全组 ' + m.sharePct + '% / 目标份额 ' + qPct + '%（约为目标的 ' + qUsed + '%）。' : m.sharePct + '% of group vs ' + qPct + '% target (' + qUsed + '%).')
        : (lang === 'zh' ? '当前筛选窗口内暂无上报用量。' : 'No reported usage in this window.'),
    ) + '</div>';
  }

  const notes = [];
  const clockSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.8V8.2L10.3 9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
  const resetSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.4-3.5M13 3v2.5h-2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const lockSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.8" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" stroke="currentColor" stroke-width="1.4"/></svg>';

  if (m.lock?.locked) {
    const cd = m.lock.until && Number(m.lock.until) > Date.now() ? fmtResetCountdown(Number(m.lock.until) - Date.now()) : '';
    const scoped = Array.isArray(m.lock.lockedPools) && m.lock.lockedPools.length === 1
      ? (m.lock.lockedPools[0] === 'thirdParty' ? 'Claude' : 'Gemini')
      : '';
    const lockLine = m.lock.source === 'manual'
      ? (lang === 'zh' ? '当前为管理员手动锁定' + (m.lock.reason ? '（' + m.lock.reason + '）' : '') : 'Manually locked by admin')
      : (lang === 'zh'
          ? '已触发自动锁定' + (scoped ? '（仅限 ' + scoped + ' 池）' : '') + (cd ? ' · 预计 ' + cd + ' 后恢复' : '')
          : 'Auto-locked' + (scoped ? ' (' + scoped + ' pool)' : '') + (cd ? ' · resets in ' + cd : ''));
    notes.push('<div class="qtip-note is-danger">' + lockSvg + '<span>' + esc(lockLine) + '</span></div>');
  }
  if (isSubMode && m.quotaProvisional) {
    const provNames = Array.isArray(su?.pendingMembers) ? su.pendingMembers.filter(Boolean).join(lang === 'zh' ? '、' : ', ') : '';
    const provTxt = provNames
      ? (lang === 'zh' ? '待 ' + provNames + ' 同步，当前按已上报用量估算' : 'Awaiting ' + provNames + ' sync; estimated from reported usage')
      : (lang === 'zh' ? '部分设备待同步，当前按已上报用量估算' : 'Estimated from reported usage while awaiting peer syncs');
    notes.push('<div class="qtip-note is-warn">' + clockSvg + '<span>' + esc(provTxt) + '</span></div>');
  }
  if (isSubMode) {
    notes.push('<div class="qtip-note">' + resetSvg + '<span>' + esc(lang === 'zh' ? '主号周额度重置后限额自动归零，历史用量保留' : 'Limits reset automatically with weekly quota; history is kept') + '</span></div>');
  }

  return '<div class="qtip-head">' +
      '<span class="qtip-title"><span class="dot" style="width:7px;height:7px;background:' + esc(m.color || 'var(--primary)') + '"></span><span>' + esc(m.name + ' · ' + titleTxt) + '</span></span>' +
      '<span class="qtip-cap-pill mono">' + esc(capPillTxt) + '</span>' +
    '</div>' +
    bodyHtml +
    (notes.length ? '<div class="qtip-notes">' + notes.join('') + '</div>' : '');
}

function renderBoard(d) {
  if (typeof syncExportCsvBtn === 'function') syncExportCsvBtn();
  if (d.serverVersion) {
    boardServerVersion = d.serverVersion;
    syncDisplayedVersion(d.serverVersion);
  }
  try { renderNoticeSummary(d.notices); } catch {}
  try { renderDeviceHealthBanner(d); } catch {}
  try { renderQuotaEvidenceBanner(d); } catch {}
  try { renderHome(d); } catch (err) { console.error('home', err); }
  const title = d.boardTitle || 'Antigravity 家庭组';
  document.getElementById('boardTitle').textContent = title;
  document.title = title;
  document.getElementById('updatedLine').textContent = new Date(d.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  const s = d.summary || {};
  const tb = d.tokensBreakdown || {};
  const rec = d.creditsReconciliation || {};
  const cyc = d.cycleInfo || {};
  const isPoolMode = s.quotaMode === 'pool';
  const isSubMode = s.quotaMode === 'subscription';
  const maxSeats = d.rules.maxMembers || 6;
  const allPendingWindows = (s.quotaWindows || []).filter((w) => w.status === 'pending');
  const weeklyCoveragePending = allPendingWindows.find(
    (w) => String(w.pool || '').endsWith('weekly') && w.reason === 'coverage',
  ) || null;
  // No "家庭额度待核对" banner (owner, 2026-12-18: 有就有，没有就没有): quota that went down with nobody reporting
  // any usage is charged to nobody, shown as 没人上报 in the weekly bar, and checked in the owner's 额度核对.
  const coverageBanner = document.getElementById('coverageBanner');
  coverageBanner.className = 'callout';
  coverageBanner.textContent = '';

  const myBanner = document.getElementById('myStatusBanner');
  if (myBanner) {
    const me = myMemberId ? (d.members || []).find((m) => m.id === myMemberId) : null;
    if (!me) {
      myBanner.className = 'callout';
      myBanner.innerHTML = '';
    } else {
      const meLock = me.lock || null;
      const lockIco = '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      const infoIco = '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.4"/><path d="M8 5.2V8.5M8 10.9H8.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      const meCd = meLock?.until && Number(meLock.until) > Date.now()
        ? fmtResetCountdown(Number(meLock.until) - Date.now())
        : '';
      const resetNote = meCd
        ? (lang === 'zh' ? ' · 预计 ' + meCd + ' 后自动恢复' : ' · resets in ' + meCd)
        : '';
      let bCls = 'callout';
      let bHtml = '';
      if (meLock?.locked) {
        const scoped = Array.isArray(meLock.lockedPools) && meLock.lockedPools.length === 1 ? meLock.lockedPools[0] : '';
        bCls = 'callout show warn-box';
        if (meLock.source === 'manual') {
          const reasonTxt = meLock.reason ? (lang === 'zh' ? '（' + meLock.reason + '）' : ' (' + meLock.reason + ')') : '';
          bHtml = lockIco + '<span class="my-banner-text"><span class="callout-strong">' + esc(me.name) + '</span> ' +
            esc(lang === 'zh'
              ? '当前已被管理员手动锁定' + reasonTxt + resetNote + '。切换非家庭组个人 Google 账号可正常使用，或联系管理员解锁。'
              : 'is manually locked by the family manager' + reasonTxt + resetNote + '. Switch to a personal Google account to continue or ask the manager to unlock.') + '</span>';
        } else if (scoped === 'gemini' || scoped === 'thirdParty') {
          const lockedFam = scoped === 'thirdParty' ? 'Claude' : 'Gemini';
          const altFam = scoped === 'thirdParty' ? 'Gemini' : 'Claude';
          const pObj = scoped === 'thirdParty' ? me.subscriptionUsage?.thirdParty : me.subscriptionUsage?.gemini;
          const pctDetail = pObj && pObj.memberPoolPct != null
            ? (lang === 'zh' ? '（已用总池 ' + pObj.memberPoolPct + '% / 限额 ' + me.quotaPct + '%）' : ' (' + pObj.memberPoolPct + '% / ' + me.quotaPct + '% limit)')
            : '';
          bHtml = lockIco + '<span class="my-banner-text"><span class="callout-strong">' +
            esc(lang === 'zh' ? '你的 ' + lockedFam + ' 周限额已超额' + pctDetail : 'Your ' + lockedFam + ' weekly quota is over limit' + pctDetail) + '</span>' +
            esc(lang === 'zh'
              ? '，已自动暂停 ' + lockedFam + ' 模型' + resetNote + '。当前 ' + altFam + ' 池仍有额度，显式切换 ' + altFam + ' 模型或切个人号可继续使用。'
              : ' — ' + lockedFam + ' models are paused' + resetNote + '. Switch to ' + altFam + ' or a personal account to continue.') + '</span>';
        } else {
          bHtml = lockIco + '<span class="my-banner-text"><span class="callout-strong">' +
            esc(lang === 'zh' ? '你的本轮家庭组配额已超限，客户端已自动暂停' : 'Your family quota is over limit and client access is paused') + '</span>' +
            esc(lang === 'zh'
              ? resetNote + '。切换到自己的非家庭组 Google 账号可继续使用，或联系管理员调整限额。'
              : resetNote + '. Switch to a personal Google account to continue or contact your family manager.') + '</span>';
        }
      } else if (me.updateDeviceCount > 0) {
        const minVerTxt = d.rules?.minClientVersion ? ' v' + d.rules.minClientVersion : '';
        bCls = 'callout show amber-box';
        bHtml = infoIco + '<span class="my-banner-text"><span class="callout-strong">' +
          esc(lang === 'zh' ? '你的客户端版本低于家庭组最低要求' + minVerTxt : 'Your client is below the minimum required version' + minVerTxt) + '</span>' +
          esc(lang === 'zh' ? '，同步已暂停，请先更新客户端以恢复正常使用。' : ' — sync is paused until you update.') + '</span>' +
          '<span class="my-banner-actions"><button type="button" class="btn btn-sm" data-recovery-copy="agy-family update && agy-family sync">' + esc(lang === 'zh' ? '复制更新命令' : 'Copy update cmd') + '</button></span>';
      } else if (meLock?.deferred) {
        const pendShort = formatPendingMembersShort(meLock.pendingMembers, 2);
        bCls = 'callout show amber-box';
        bHtml = infoIco + '<span class="my-banner-text"><span class="callout-strong">' +
          esc(lang === 'zh' ? '你的本轮估算用量已超限（暂缓自动锁）' : 'Your estimated usage is over limit (auto-lock held)') + '</span>' +
          esc(lang === 'zh'
            ? '，因已上报消耗较少暂未锁定' + (pendShort ? '（待 ' + pendShort + ' 同步核实）' : '') + '，建议留意用量。'
            : ' while awaiting ' + (pendShort || 'peer') + ' sync.') + '</span>';
      } else if (me.quotaStatus === 'over') {
        bCls = 'callout show amber-box';
        bHtml = infoIco + '<span class="my-banner-text"><span class="callout-strong">' +
          esc(lang === 'zh' ? '你的本轮用量已超出约定份额（' + me.quotaPct + '%）' : 'Your usage is over your agreed share (' + me.quotaPct + '%)') + '</span>' +
          esc(lang === 'zh' ? '，建议错峰或节流以照顾家庭组共享额度。' : ' — consider pacing usage to leave room for the family pool.') + '</span>';
      }
      myBanner.className = bCls;
      myBanner.innerHTML = bHtml;
    }
  }

  if (d.rules && Number.isFinite(Number(d.rules.timezoneOffsetMin))) {
    boardTzOffsetMin = Number(d.rules.timezoneOffsetMin);
  }
  updateRangeTriggerLabel(d.window || null);

  // KPI 1: Hero Usage / Pool %
  const winFromShort = d.window?.fromDate ? fmtShortDate(d.window.fromDate) : '';
  const winToShort = d.window?.toDate ? fmtShortDate(d.window.toDate) : winFromShort;
  const customRangeTitle = winFromShort
    ? (winFromShort === winToShort ? winFromShort : winFromShort + ' – ' + winToShort)
    : (lang === 'zh' ? '自定义范围' : 'Custom range');
  const periodNames = isPoolMode
    ? {
        today: lang === 'zh' ? '今日共享总池已用' : 'Today pool used',
        yesterday: lang === 'zh' ? '昨日共享总池已用' : 'Yesterday pool used',
        '7d': lang === 'zh' ? '近 7 天共享总池已用' : '7d pool used',
        cycle: lang === 'zh' ? '本周期共享总池已用' : 'Cycle pool used',
        '30d': lang === 'zh' ? '近 30 天共享总池已用' : '30d pool used',
        custom: lang === 'zh' ? customRangeTitle + ' 共享总池已用' : customRangeTitle + ' pool used',
      }
    : {
        today: lang === 'zh' ? '今日家庭组总用量' : 'Today family usage',
        yesterday: lang === 'zh' ? '昨日家庭组总用量' : 'Yesterday family usage',
        '7d': lang === 'zh' ? '近 7 天家庭组总用量' : '7-day family usage',
        cycle: lang === 'zh' ? '本周期家庭组总用量' : 'Cycle family usage',
        '30d': lang === 'zh' ? '近 30 天家庭组总用量' : '30-day family usage',
        custom: lang === 'zh' ? customRangeTitle + ' 家庭组总用量' : customRangeTitle + ' usage',
      };
  document.getElementById('heroEyebrow').textContent = periodNames[d.period] || t('heroSpend');
  const mq = d.masterSubscriptionQuota || null;
  const pickNextReset = (aAt, aIn, bAt, bIn) => {
    const cands = [];
    if (aAt && Number(aIn) > 0) cands.push({ resetAt: Number(aAt), resetInMs: Number(aIn) });
    if (bAt && Number(bIn) > 0) cands.push({ resetAt: Number(bAt), resetInMs: Number(bIn) });
    cands.sort((x, y) => x.resetAt - y.resetAt);
    return cands[0] || null;
  };
  const gMq = mq?.gemini || {};
  const tpMq = mq?.thirdParty || {};
  const next5h = mq?.configured
    ? pickNextReset(gMq.fiveHourResetAt, gMq.fiveHourResetInMs, tpMq.fiveHourResetAt, tpMq.fiveHourResetInMs)
    : null;
  const nextWk = mq?.configured
    ? pickNextReset(gMq.weeklyResetAt, gMq.weeklyResetInMs, tpMq.weeklyResetAt, tpMq.weeklyResetInMs)
    : null;
  const has5hData = Boolean(mq?.configured && (gMq.fiveHourPct != null || tpMq.fiveHourPct != null));
  const hasWkData = Boolean(mq?.configured && (gMq.weeklyPct != null || tpMq.weeklyPct != null));
  const subResetCd = nextWk ? fmtResetCountdown(nextWk.resetInMs) : (isSubMode ? fmtResetCountdown(s.quotaResetInMs) : '');
  const heroResetEl = document.getElementById('heroPacingReset');
  if (heroResetEl) {
    if (mq?.configured && (has5hData || hasWkData)) {
      const parts = [];
      const tipParts = [];
      // This card totals the weekly cycle, so its corner names only the weekly reset; the 5-hour window stays in the tooltip (and in the quota card).
      if (has5hData) {
        if (next5h) {
          const cd5 = fmtResetCountdown(next5h.resetInMs);
          tipParts.push((lang === 'zh' ? '5 小时重置：' : '5h reset: ') + new Date(next5h.resetAt).toLocaleString() + ' (' + cd5 + ')');
        } else {
          tipParts.push(lang === 'zh' ? '5 小时额度：满额待触发' : '5h quota: full / ready');
        }
      }
      if (hasWkData) {
        if (nextWk) {
          const cdW = fmtResetCountdown(nextWk.resetInMs);
          const tmW = fmtResetTimeShort(nextWk.resetAt, true);
          parts.push(lang === 'zh' ? '周额度 ' + cdW + ' 后重置（' + tmW + '）' : 'Weekly resets in ' + cdW + ' (' + tmW + ')');
          tipParts.push((lang === 'zh' ? '周额度重置：' : 'Weekly reset: ') + new Date(nextWk.resetAt).toLocaleString() + ' (' + cdW + ')');
        } else {
          parts.push(lang === 'zh' ? '周额度满额' : 'Weekly full');
          tipParts.push(lang === 'zh' ? '周额度：满额待触发' : 'Weekly quota: full / ready');
        }
      }
      heroResetEl.textContent = parts.join(' · ');
      heroResetEl.title = tipParts.join('\\n');
    } else {
      heroResetEl.textContent = cyc.nextResetLabel
        ? (lang === 'zh' ? cyc.nextResetLabel + ' 重置 (' + cyc.daysRemaining + 'd)' : 'Resets ' + cyc.nextResetLabel)
        : '';
      heroResetEl.title = '';
    }
  }

  if (isPoolMode) {
    document.getElementById('heroTotalUsd').textContent = (s.poolUsedPct ?? 0) + '%';
    document.getElementById('heroCapContext').textContent = lang === 'zh'
      ? '总池 ' + Number(s.poolTotalCredits || 0).toLocaleString() + ' Credits · 折算参考 ' + fmtUsd(s.totalUsd)
      : Number(s.poolTotalCredits || 0).toLocaleString() + ' Credits · ref ' + fmtUsd(s.totalUsd);
  } else {
    document.getElementById('heroTotalUsd').textContent = fmtTok(s.totalTokens) + ' Tokens';
    const planExtra = Number(d.rules?.monthlyPlanCost || 0) > 0
      ? ' · ' + (lang === 'zh' ? '月费 ' : 'plan ') + fmtMoney(d.rules.monthlyPlanCost, d.rules.monthlyPlanCurrency)
      : '';
    document.getElementById('heroCapContext').textContent = lang === 'zh'
      ? (s.totalSteps || 0) + ' 轮 · 参考 ' + fmtUsd(s.totalUsd) + planExtra
      : (s.totalSteps || 0) + ' steps · ref ' + fmtUsd(s.totalUsd) + planExtra;
  }

  const deltaEl = document.getElementById('heroDeltaBadge');
  if (deltaEl) {
    const cmp = d.comparison || {};
    const dPct = cmp.deltaUsdPct;
    const cmpLblMap = lang === 'zh'
      ? { yesterday: '较昨日', prevDay: '较前日', prev7d: '较前7天', prev30d: '较前30天', prevCycle: '较上周期', prevRange: '较上期' }
      : { yesterday: 'vs yest', prevDay: 'vs prev', prev7d: 'vs prev 7d', prev30d: 'vs prev 30d', prevCycle: 'vs prev', prevRange: 'vs prev' };
    if (dPct !== null && dPct !== undefined && Number(cmp.prevTotalUsd || 0) >= 0.05 && Number(s.totalUsd || 0) > 0) {
      const sign = dPct > 0 ? '↑ +' : dPct < 0 ? '↓ ' : '';
      deltaEl.className = 'delta-badge mono' + (dPct > 5 ? ' up' : dPct < -5 ? ' down' : '');
      deltaEl.textContent = sign + Math.round(dPct) + '% ' + (cmpLblMap[cmp.labelKey] || '');
      deltaEl.style.display = 'inline-flex';
    } else {
      deltaEl.style.display = 'none';
    }
  }

  // KPI 2: Quota Balance & Online Seats
  const overCnt = Number(s.overQuotaCount) || 0;
  const warnCnt = Number(s.warnQuotaCount) || 0;
  const isLowSample = Boolean(s.isLowSampleRelative);
  let quotaCls = overCnt > 0 ? 'ntag-over' : warnCnt > 0 ? 'ntag-warn' : 'ntag-good';
  let quotaText = overCnt > 0
    ? (lang === 'zh' ? overCnt + ' 人超出份额' : overCnt + ' over share')
    : warnCnt > 0
      ? (lang === 'zh' ? warnCnt + ' 人略超份额' : warnCnt + ' above share')
      : (lang === 'zh' ? '份额均衡' : 'Balanced');
  if (isLowSample && !isPoolMode && !isSubMode && (overCnt > 0 || warnCnt > 0 || s.totalUsd === 0)) {
    quotaCls = s.totalUsd > 0 ? 'ntag-gray' : 'ntag-good';
    quotaText = s.totalUsd > 0
      ? (lang === 'zh' ? '早期样本 · 暂不预警' : 'Early sample')
      : (lang === 'zh' ? '当前窗口无消耗' : 'No usage yet');
  }
  const pendingQuotaCnt = Number(s.pendingQuotaCount) || 0;
  document.getElementById('kpiSeatsBadge').textContent =
    (lang === 'zh' ? '在线 ' : 'Online ') + (s.onlineCount || 0) + '/' + (s.memberCount || 0) + ' (' + maxSeats + ')';
  const allPending = pendingQuotaCnt > 0 && pendingQuotaCnt >= (s.memberCount || 0) && !overCnt && !warnCnt;
  if (allPending) {
    quotaCls = 'ntag-warn';
    quotaText = lang === 'zh' ? '个人份额待核对' : 'Personal shares pending';
  }
  let kpiQuotaHtml = '';
  if (isSubMode && !allPending && (overCnt > 0 || warnCnt > 0)) {
    const membersList = d.members || [];
    const poolPills = [
      { key: 'gemini', fam: 'Gemini' },
      { key: 'thirdParty', fam: 'Claude' },
    ].map(({ key, fam }) => {
      // The owner is not judged against a share, so it is left out of these counts.
      const pools = membersList.filter((m) => !m.quotaImmune).map((m) => m.subscriptionUsage?.[key]).filter((p) => p && p.available);
      if (pools.length === 0) return '';
      const pOver = pools.filter((p) => p.status === 'over').length;
      const pFull = pools.filter((p) => p.status !== 'over' && Number(p.quotaUsedPct) >= 100).length;
      const pWarn = pools.filter((p) => p.status === 'warn' && Number(p.quotaUsedPct) < 100).length;
      let cls = 'ntag-good';
      let lbl = lang === 'zh' ? fam + ' 正常' : fam + ' OK';
      if (pOver > 0) {
        cls = 'ntag-over';
        lbl = lang === 'zh' ? fam + ' ' + pOver + ' 人超额' : fam + ' ' + pOver + ' over';
      } else if (pFull > 0) {
        cls = 'ntag-warn';
        lbl = lang === 'zh' ? fam + ' ' + pFull + ' 人已满额' : fam + ' ' + pFull + ' full';
      } else if (pWarn > 0) {
        cls = 'ntag-warn';
        lbl = lang === 'zh' ? fam + ' ' + pWarn + ' 人接近上限' : fam + ' ' + pWarn + ' near';
      }
      return '<span class="ntag ' + cls + '" style="font-size:11.5px;padding:3px 8px">' + famIcon(fam) + esc(lbl) + '</span>';
    }).filter(Boolean);
    if (poolPills.length > 0) {
      kpiQuotaHtml = poolPills.join('');
    }
  }
  document.getElementById('kpiQuotaMain').innerHTML = kpiQuotaHtml ||
    ('<span class="ntag ' + quotaCls + '" style="font-size:12.5px;padding:3px 10px">' + esc(quotaText) + '</span>');
  const hasCustomQuota = (d.members || []).some((m) => !m.isAutoQuota);
  const equalShareLbl = s.memberCount > 0 ? (Math.round((100 / s.memberCount) * 10) / 10) + '%' : '100%';
  const hasOffline = (d.members || []).some((m) => (m.presence ? m.presence === 'offline' : !m.online) && !(Number(m.quotaPct) === 0 && !m.isAutoQuota && !m.lastSeenAt));
  const covPendingFull = weeklyCoveragePending && Array.isArray(weeklyCoveragePending.uncoveredMembers)
    ? weeklyCoveragePending.uncoveredMembers.filter(Boolean).join(lang === 'zh' ? '、' : ', ')
    : '';
  // No "n/m 已核对": the server reads the quota every ten minutes, so some switched-off computer is always behind it.
  const covNote = '';
  const kpiQuotaSubEl = document.getElementById('kpiQuotaSub');
  kpiQuotaSubEl.title = covPendingFull
    ? (lang === 'zh' ? '待 ' + covPendingFull + ' 同步最新观测' : 'Awaiting sync from ' + covPendingFull)
    : '';
  kpiQuotaSubEl.textContent = isSubMode
    ? (hasCustomQuota
        ? (lang === 'zh' ? '按同模型池上报用量估算个人份额' : 'Estimates use reported usage in each pool')
        : (lang === 'zh' ? '按主号周额度自动均分 · ' + equalShareLbl + '/人' : 'Master weekly quota · ' + equalShareLbl + ' each')) +
      covNote +
      (hasOffline && !covNote ? (lang === 'zh' ? ' · 含离线成员' : ' · offline members') : '')
    : isLowSample && !isPoolMode && s.totalUsd > 0
      ? (lang === 'zh' ? '总额达 $5 且多人活跃后启用份额预警' : 'Alerts activate once spend ≥ $5')
      : hasCustomQuota
        ? (lang === 'zh' ? '按自定义配额比例核算' : 'Custom percentage split')
        : (lang === 'zh' ? '自动均分 · 每人 ' + equalShareLbl : 'Auto-equal · ' + equalShareLbl + ' each');

  // KPI 3: Cache Hit & Client Split %
  syncHostedFilterButtons(tb);
  document.getElementById('kpiCacheVal').textContent = tb.totalTokens > 0 ? (tb.cacheHitPct || 0) + '%' : '—';
  document.getElementById('kpiClientSplit').textContent = s.totalUsd > 0
    ? sourceParts(tb, 'SharePct').join(' · ')
    : '';
  document.getElementById('kpiCacheSub').textContent = tb.cacheSavedUsd > 0
    ? (lang === 'zh' ? '省约参考 ' : 'Saved ref ') + fmtUsd(tb.cacheSavedUsd) + ((tb.thinkingTokens || 0) > 0 ? (lang === 'zh' ? ' · 思考 ' : ' · Think ') + fmtTok(tb.thinkingTokens) : '')
    : (lang === 'zh' ? 'Input + Cache 复用效率' : 'Prompt cache efficiency');

  // KPI 4: Master Account Subscription Quota (5h / Weekly live remaining %)
  const k4Title = document.getElementById('kpiMasterTitle');
  const k4Meta = document.getElementById('kpiMasterMeta');
  const k4Body = document.getElementById('kpiMasterBody');
  const k4Sub = document.getElementById('kpiMasterSub');
  if (k4Title) k4Title.textContent = t('kpiMaster');
  if (mq && mq.configured) {
    const rawTier = (mq.planTier || '').trim();
    const shortTier = rawTier.startsWith('Google AI ') ? rawTier.slice(10).trim() : (rawTier || 'Plan');
    const syncAge = fmtAgo(mq.observedAt || mq.updatedAt);
    if (k4Meta) {
      k4Meta.style.color = mq.stale ? 'var(--warn)' : 'var(--muted)';
      k4Meta.innerHTML = '<span class="mq-tier-pill">' + esc(shortTier) + '</span> ' + esc(syncAge);
    }
    // The window names (5 hours / weekly) head the two columns once; each slot only says when it resets.
    const renderSlot = (pct, resetMs, resetAt) => {
      const hasVal = pct !== null && pct !== undefined;
      const cls = mqHealthCls(pct);
      const valStr = hasVal ? Math.round(Number(pct)) + '%' : '—';
      const cd = fmtResetCountdown(resetMs);
      const exactTm = resetAt && Number(resetMs) > 0 ? new Date(Number(resetAt)).toLocaleString() : '';
      const tip = cd
        ? (lang === 'zh' ? cd + ' 后重置' + (exactTm ? '（' + exactTm + '）' : '') : 'resets in ' + cd + (exactTm ? ' (' + exactTm + ')' : ''))
        : '';
      return '<div class="mq-slot" title="' + esc(tip) + '">' +
        '<div class="mq-slot-top"><span>' + esc(cd ? (lang === 'zh' ? cd + ' 后重置' : 'resets in ' + cd) : '') + '</span><strong class="mono ' + cls + '">' + esc(valStr) + '</strong></div>' +
        '<div class="mq-track"><div class="mq-fill ' + cls + '" style="width:' + (hasVal ? Math.max(0, Math.min(100, Number(pct))) : 0) + '%"></div></div>' +
      '</div>';
    };
    const g = mq.gemini || {};
    const tp = mq.thirdParty || {};
    if (k4Body) {
      k4Body.innerHTML =
        '<div class="mq-bars">' +
          '<div class="mq-row mq-head"><span></span><span>' + esc(lang === 'zh' ? '5 小时额度' : '5-hour') + '</span><span>' + esc(lang === 'zh' ? '每周额度' : 'Weekly') + '</span></div>' +
          '<div class="mq-row"><span class="mq-fam">' + famLabelHtml('Gemini') + '</span>' +
            renderSlot(g.fiveHourPct, g.fiveHourResetInMs, g.fiveHourResetAt) +
            renderSlot(g.weeklyPct, g.weeklyResetInMs, g.weeklyResetAt) +
          '</div>' +
          '<div class="mq-row"><span class="mq-fam">' + famLabelHtml('Claude') + '</span>' +
            renderSlot(tp.fiveHourPct, tp.fiveHourResetInMs, tp.fiveHourResetAt) +
            renderSlot(tp.weeklyPct, tp.weeklyResetInMs, tp.weeklyResetAt) +
          '</div>' +
        '</div>';
    }
    if (k4Sub) {
      k4Sub.className = 'kpi-sub mono mq-sub';
      k4Sub.style.color = '';
      let syncLabel = '';
      if (mq.syncMode === 'collaborative' && mq.latestContributorName) {
        syncLabel = lang === 'zh'
          ? (mq.contributorCount > 1
              ? '成员 ' + mq.latestContributorName + ' 等 ' + mq.contributorCount + ' 人协同'
              : '成员 ' + mq.latestContributorName + ' 协同同步')
          : (mq.contributorCount > 1
              ? 'Synced by ' + mq.contributorCount + ' members'
              : 'Synced via ' + mq.latestContributorName);
      } else if (mq.syncMode === 'reconciled' && mq.contributorCount > 1) {
        syncLabel = lang === 'zh' ? mq.contributorCount + ' 人协同校准' : mq.contributorCount + '-way reconciled';
      } else if (!mq.stale && (!mq.syncMode || mq.syncMode === 'master')) {
        syncLabel = lang === 'zh' ? '主号实时同步' : 'Synced from master';
      }

      const rows = [];
      if (mq.accountLabel || syncLabel) {
        rows.push(
          '<div class="mq-sub-row">' +
            (mq.accountLabel ? '<span class="mq-sub-acct">' + esc(mq.accountLabel) + '</span>' : '') +
            (syncLabel ? '<span class="mq-sub-item">' + esc(syncLabel) + '</span>' : '') +
          '</div>',
        );
      }
      if (mq.stale) {
        rows.push(
          '<div class="mq-sub-row"><span class="mq-sub-item warn">' +
            esc(lang === 'zh' ? '缓存偏旧 · 待后台刷新' : 'Stale · awaiting auto-refresh') +
          '</span></div>',
        );
      }
      k4Sub.innerHTML = rows.join('');
    }
  } else {
    if (k4Meta) {
      k4Meta.style.color = 'var(--primary)';
      k4Meta.textContent = t('bindMasterLink');
    }
    if (k4Body) {
      k4Body.innerHTML = '<div class="kpi-val-row"><div class="kpi-val" style="font-size:18px;color:var(--muted)">' + (lang === 'zh' ? '待任意成员同步' : 'Awaiting sync') + '</div></div>';
    }
    if (k4Sub) {
      k4Sub.className = 'kpi-sub mono';
      k4Sub.style.color = 'var(--muted)';
      k4Sub.textContent = lang === 'zh' ? '主号或任一已核验成员使用 agy 后自动捕获' : 'Auto-captured when master or any verified member uses agy';
    }
  }

  // Rules caption in Member Panel Header
  document.getElementById('rulesLine').textContent = isSubMode
    ? (lang === 'zh'
        ? '上限 ' + maxSeats + ' 人 · ' + (subResetCd ? '主号周额度 ' + subResetCd + ' 后自动重置' : '限额随主号周额度自动重置') + '（历史用量保留）· 点击成员展开'
        : 'Max ' + maxSeats + ' · ' + (subResetCd ? 'weekly quota resets in ' + subResetCd : 'auto-resets with master quota') + ' (history kept) · click row to expand')
    : (lang === 'zh'
        ? '上限 ' + maxSeats + ' 人 · 限额随主号周额度自动重置（历史用量保留）· 点击表头排序 / 点击成员展开'
        : 'Max ' + maxSeats + ' · limits reset with master quota (history kept) · click row to expand');

  // (No low-quota strip above the board: the 主号订阅额度 card already shows every pool, and the owner found the
  // strip redundant.)

  // Proportional Share Ribbon
  const ribbon = document.getElementById('shareRibbon');
  const legend = document.getElementById('shareLegend');
  const activeSpenders = ownerLast((d.members || []).filter((m) => m.usedUsd > 0));
  // Subscription mode: the weekly pool tanks; otherwise (or without a pool reading yet) the $ ribbon.
  let tanks = null;
  try { tanks = renderPoolTanks(d); } catch { tanks = null; }
  const ribbonStrip = document.getElementById('ribbonStrip');
  if (ribbonStrip) ribbonStrip.classList.toggle('is-tanks', Boolean(tanks));
  if (tanks) {
    ribbon.innerHTML = tanks.body;
    legend.innerHTML = tanks.caption;
    fitTankLabels();
  } else if (!activeSpenders.length) {
    ribbon.innerHTML = '';
    const jumpBtns = d.period === 'today'
      ? ' <button type="button" class="empty-quick-btn" data-quick-period="yesterday">' + (lang === 'zh' ? '查看昨日' : 'Yesterday') + '</button>' +
        ' <button type="button" class="empty-quick-btn" data-quick-period="7d">' + (lang === 'zh' ? '查看近 7 天' : 'Last 7d') + '</button>'
      : ' <button type="button" class="empty-quick-btn" data-quick-period="30d">' + (lang === 'zh' ? '查看近 30 天' : 'Last 30d') + '</button>';
    legend.innerHTML = '<span style="color:var(--muted)">' + (lang === 'zh' ? '当前窗口暂无用量记录' : 'No usage recorded in this window yet') + '</span>' + jumpBtns;
  } else {
    ribbon.innerHTML = activeSpenders.map((m) =>
      '<div class="ribbon-seg" data-jump-member="' + esc(m.id) + '" style="width:' + Math.max(1.5, m.sharePct) + '%;background:' + esc(m.color) + '" title="' + esc(m.name) + ' · ' + esc(t('colUsd')) + ' ' + fmtPct(m.sharePct, m.usedUsd) + '"></div>'
    ).join('');
    const ribbonLabel = activeSpenders.length === 1
      ? (lang === 'zh' ? '组内占比（仅 1 人已上报，非额度上限）' : 'Group split (1 active reporter, not quota limit)')
      : (lang === 'zh' ? '组内占比（仅已上报成员间分布）' : 'Group split (among reported members)');
    legend.innerHTML = '<span title="' + esc(t('reportedShareHelp')) + '">' + esc(ribbonLabel) + '</span>' + activeSpenders.slice(0, 6).map((m) =>
      '<span class="legend-item"><span class="dot" style="background:' + esc(m.color) + '"></span><span>' + esc(m.name) + '</span><strong class="mono" style="color:var(--ink);font-weight:500">' + fmtPct(m.sharePct, m.usedUsd) + '</strong>' +
      '</span>'
    ).join('');
  }

  lastBoardMembers = {};
  (d.members || []).forEach((m) => { lastBoardMembers[m.id] = m; });
  renderMemberRows(d);
  renderActivityChart(d);
  renderModelBreakdown(d);
}

function renderModelBreakdown(d) {
  const focus = focusedMemberDetail && expandedMemberId === focusedMemberDetail.id ? focusedMemberDetail : null;
  const models = focus ? (focus.modelBreakdown || []) : (d.modelBreakdown || []);
  const tb = focus ? (focus.tokensBreakdown || {}) : (d.tokensBreakdown || {});

  const subCap = document.getElementById('modelSubCaption');
  if (subCap) {
    const pSrc = d.rules?.pricingSource || 'builtin';
    subCap.textContent = focus
      ? (lang === 'zh' ? focus.name + ' · 三级定价 (' + pSrc + ')' : focus.name + ' · ' + pSrc)
      : (lang === 'zh' ? '三级定价 (' + pSrc + ') · $/1M In/Out/Cache' : '3-tier (' + pSrc + ') · $/1M');
  }
  const ml = document.getElementById('modelList');
  const estTip = lang === 'zh' ? '未知新模型枚举，按保守参考单价估算' : 'Fallback model pricing';
  if (!models.length) {
    ml.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px 0">' + (lang === 'zh' ? '当前窗口暂无模型使用记录' : 'No model usage in this window yet') + '</div>';
  } else {
    ml.innerHTML = models.slice(0, 5).map((m, i) => {
      const c = CURSOR_TIMELINE_COLORS[i % CURSOR_TIMELINE_COLORS.length];
      const barPct = m.usd > 0 ? Math.max(2, Math.min(100, m.sharePct)) : 0;
      const rateStr = m.rate ? fmtRateShort(m.rate) : '';
      const metaLeft = (m.tokens > 0 ? fmtTok(m.tokens) : '') + (m.steps > 0 ? (m.tokens > 0 ? ' · ' : '') + m.steps + (lang === 'zh' ? ' 轮' : ' steps') : '');
      const rowTitle = rateStr ? (lang === 'zh' ? '生效单价 (每 1M In/Out/Cache)：' : 'Rate per 1M: ') + rateStr : '';
      return '<div title="' + esc(rowTitle) + '">' +
        '<div class="model-row">' +
          '<span class="model-name"><span class="dot" style="background:' + c + '"></span><span class="model-name-text">' + esc(m.model) + (m.isEstimated ? ' <span class="ntag ntag-gray" title="' + esc(estTip) + '">est</span>' : '') + '</span></span>' +
          '<span class="mono" style="font-size:11.5px;white-space:nowrap;flex-shrink:0"><strong style="color:var(--ink);font-weight:500">' + fmtPct(m.sharePct, m.usd) + '</strong> <span style="color:var(--muted)">(' + fmtUsd(m.usd) + ')</span></span>' +
        '</div>' +
        '<div class="meter-track"><div class="meter-fill" style="width:' + barPct + '%;background:' + c + '"></div></div>' +
        (metaLeft || rateStr ? '<div class="model-meta mono"><span>' + esc(metaLeft) + '</span><span>' + esc(rateStr) + '</span></div>' : '') +
      '</div>';
    }).join('');
  }

  // Token Composition Strip using Cursor Timeline Pastels (#9fc9a2 mint, #9fbbe0 blue, #dfa88f peach)
  const tokEl = document.getElementById('tokenMixBar');
  if (tb.totalTokens > 0) {
    const inPct = Math.round((tb.inputTokens / tb.totalTokens) * 1000) / 10;
    const outPct = Math.round((tb.outputTokens / tb.totalTokens) * 1000) / 10;
    const cachePct = Math.max(0, Math.round((tb.cacheReadTokens / tb.totalTokens) * 1000) / 10);
    const thinkPart = (tb.thinkingTokens || 0) > 0
      ? '<span class="legend-item"><span class="dot" style="width:6px;height:6px;background:var(--tl-edit)"></span>Think ' + fmtTok(tb.thinkingTokens) + '</span>'
      : '';
    tokEl.innerHTML =
      '<div class="tok-strip">' +
        '<div class="tok-strip-head">' +
          '<span style="font-weight:500;color:var(--body)">' + esc(lang === 'zh' ? 'Token 构成' : 'Token mix') + '</span>' +
          '<span class="mono" style="color:var(--good)">' + (tb.cacheHitPct || 0) + '% ' + esc(lang === 'zh' ? '缓存命中' : 'cache hit') + '</span>' +
        '</div>' +
        '<div class="tok-bar">' +
          (tb.cacheReadTokens > 0 ? '<span style="width:' + Math.max(1, cachePct) + '%;background:var(--tl-grep)" title="Cache Read ' + fmtTok(tb.cacheReadTokens) + ' (' + fmtUsd(tb.cacheReadUsd) + ')"></span>' : '') +
          (tb.inputTokens > 0 ? '<span style="width:' + Math.max(1, inPct) + '%;background:var(--tl-read)" title="Input ' + fmtTok(tb.inputTokens) + ' (' + fmtUsd(tb.inputUsd) + ')"></span>' : '') +
          (tb.outputTokens > 0 ? '<span style="width:' + Math.max(1, outPct) + '%;background:var(--tl-thinking)" title="Output ' + fmtTok(tb.outputTokens) + ' (' + fmtUsd(tb.outputUsd) + ')"></span>' : '') +
        '</div>' +
        '<div class="tok-legend mono">' +
          '<span class="legend-item"><span class="dot" style="width:6px;height:6px;background:var(--tl-grep)"></span>Cache ' + fmtTok(tb.cacheReadTokens) + '</span>' +
          '<span class="legend-item"><span class="dot" style="width:6px;height:6px;background:var(--tl-read)"></span>In ' + fmtTok(tb.inputTokens) + '</span>' +
          '<span class="legend-item"><span class="dot" style="width:6px;height:6px;background:var(--tl-thinking)"></span>Out ' + fmtTok(tb.outputTokens) + '</span>' +
          thinkPart +
        '</div>' +
      '</div>';
  } else {
    tokEl.innerHTML = '';
  }
}
`;
