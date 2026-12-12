// This renderer is embedded in the browser script via Function.prototype.toString().
// Keep it free of nested named function bindings so bundler keepNames transforms (esbuild __name) never leak into browser code.
export function renderVersionReports(reports, collapsible = true) {
  const zh = lang === 'zh';
  const visible = (reports || []).filter(d => d.status !== 'ok');
  if (!visible.length) return '';
  const count = visible.filter(d => d.status !== 'recovered').length;
  const copySvg = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.2" y="5.2" width="8.3" height="8.3" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M10.8 5.2V3.9A1.4 1.4 0 0 0 9.4 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9V9.4A1.4 1.4 0 0 0 3.9 10.8H5.2" stroke="currentColor" stroke-width="1.4"/></svg>';
  const aiSvg = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2L9.4 6.1L13.3 7.5L9.4 8.9L8 12.8L6.6 8.9L2.7 7.5L6.6 6.1L8 2.2Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';

  const rows = visible.map(d => {
    const suffix = /^[a-z0-9_-]{4,31}$/i.test(d.suffix) ? d.suffix : '';
    const rawVer = safeVersion(d.version);
    const rawMin = safeVersion(d.minVersion);
    const version = rawVer || (zh ? '未知' : 'unknown');
    const minimum = rawMin || (zh ? '未设置' : 'unset');
    const verDisplay = rawVer ? 'v' + rawVer : version;
    const minDisplay = rawMin ? 'v' + rawMin : minimum;
    const statusCls = d.status === 'blocked' ? 'is-blocked' : d.status === 'recovered' ? 'is-recovered' : 'is-update';
    const state = d.status === 'blocked' ? (zh ? '同步受阻' : 'Sync blocked')
      : d.status === 'recovered' ? (zh ? '已恢复同步' : 'Sync restored') : (zh ? '需要更新' : 'Update needed');
    const primaryTs = d.observedAt || d.blockedAt || null;
    const primaryDt = primaryTs ? new Date(primaryTs) : null;
    const primaryTime = primaryDt && !Number.isNaN(primaryDt.getTime())
      ? (primaryDt.getMonth() + 1) + '/' + primaryDt.getDate() + ' ' +
        String(primaryDt.getHours()).padStart(2, '0') + ':' + String(primaryDt.getMinutes()).padStart(2, '0')
      : '';
    const primaryFull = primaryDt && !Number.isNaN(primaryDt.getTime()) ? primaryDt.toLocaleString() : '';
    const blockedDt = d.blockedAt && d.observedAt && d.blockedAt !== d.observedAt ? new Date(d.blockedAt) : null;
    const blockedTime = blockedDt && !Number.isNaN(blockedDt.getTime())
      ? (blockedDt.getMonth() + 1) + '/' + blockedDt.getDate() + ' ' +
        String(blockedDt.getHours()).padStart(2, '0') + ':' + String(blockedDt.getMinutes()).padStart(2, '0')
      : '';
    const extraBlocked = blockedTime
      ? '<div class="ver-rec-sub mono">' + esc((zh ? '最近拦截 ' : 'Last block ') + blockedTime) + '</div>'
      : '';

    let card = '<div class="ver-rec-card ' + statusCls + '">' +
      '<div class="ver-rec-head">' +
        '<span class="ver-rec-badge"><span class="ver-rec-dot" aria-hidden="true"></span>' + esc(state) + '</span>' +
        '<span class="ver-rec-dev mono">#' + esc(suffix || '?') + '</span>' +
        (primaryTime ? '<span class="ver-rec-time mono" title="' + esc(primaryFull) + '">' + esc(primaryTime) + '</span>' : '') +
      '</div>' +
      '<div class="ver-rec-ver-row mono">' +
        '<span class="ver-rec-chip is-cur">' + esc((zh ? '当前 ' : 'Now ') + verDisplay) + '</span>' +
        '<span class="ver-rec-arrow" aria-hidden="true">→</span>' +
        '<span class="ver-rec-chip is-min">' + esc((zh ? '要求 ' : 'Min ') + minDisplay) + '</span>' +
      '</div>' +
      extraBlocked;

    if (d.status === 'recovered') return card + '</div>';
    if (!suffix) {
      return card + '<div class="ver-rec-warn-note">' + esc(zh ? '请先人工核对设备标识后再操作。' : 'Verify device identity before continuing.') + '</div></div>';
    }
    const guide = zh
      ? '请先让我用 agy-family info 核对本机设备标识末尾为 ' + suffix + '。上次上报版本为 ' + version + '，家庭最低要求为 ' + minimum + '。用 agy-family --version 检查实际版本。如果低于要求，征得我同意后运行 agy-family update。再次检查版本，达标后运行 agy-family sync 验证。若失败，请告诉我失败在哪一步。'
      : 'Ask me to confirm with agy-family info that this device ID ends in ' + suffix + '. Reported version: ' + version + '. Family minimum: ' + minimum + '. Check agy-family --version. If below the minimum, ask my permission before running agy-family update. Check the version again, then run agy-family sync to verify. Report the failed step if any.';
    return card +
      '<div class="ver-rec-foot">' +
        '<div class="ver-rec-cmd-line">' +
          '<span class="ver-rec-cmd-lbl">' + esc(zh ? '目标设备运行' : 'Run on device') + '</span>' +
          '<code class="ver-rec-code mono">agy-family update</code>' +
        '</div>' +
        '<div class="ver-rec-actions">' +
          '<button type="button" class="btn btn-sm" data-recovery-copy="agy-family update">' + copySvg + '<span>' + esc(zh ? '复制更新命令' : 'Copy command') + '</span></button>' +
          '<button type="button" class="btn btn-sm" data-recovery-copy="' + esc(guide) + '">' + aiSvg + '<span>' + esc(zh ? '复制 AI 说明' : 'Copy AI guide') + '</span></button>' +
        '</div>' +
      '</div></div>';
  }).join('');

  const listHtml = '<div class="ver-rec-list">' + rows + '</div>';
  const summaryLabel = count > 0
    ? count + (zh ? ' 台设备需要更新' : (count === 1 ? ' device needs updating' : ' devices need updating'))
    : (zh ? '已恢复同步 (' + visible.length + ')' : 'Sync restored (' + visible.length + ')');
  const detailsCls = count > 0
    ? (visible.some(d => d.status === 'blocked') ? 'is-blocked' : 'is-update')
    : 'is-recovered';
  return collapsible
    ? '<details class="ver-rec-details ' + detailsCls + '"><summary class="ver-rec-summary"><span class="ver-rec-summary-left"><span class="ver-rec-dot" aria-hidden="true"></span>' + esc(summaryLabel) + '</span></summary>' + listHtml + '</details>'
    : listHtml;
}
