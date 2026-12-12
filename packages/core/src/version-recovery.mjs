// Only a dotted release number (optionally with this family's `-local.N` build tag) may be interpolated
// into recovery instructions.
export function safeVersion(value) {
  return typeof value === 'string' && /^v?\d+\.\d+\.\d+(-local\.\d{1,6})?$/i.test(value) && value.length <= 24
    ? value.replace(/^v/i, '') : '';
}

export function manualRecoveryGuide(rawMinimum) {
  const minimum = safeVersion(rawMinimum);
  return '同步因版本要求暂停。' + (minimum ? '家庭最低版本 v' + minimum + '。' : '') +
    '请在目标设备运行 agy-family --version 核对版本，确认后运行 agy-family update。再次检查版本，然后运行 agy-family sync 验证恢复。';
}
