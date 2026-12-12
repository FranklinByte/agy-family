// Device status overview in the management console (family branch).

export const STYLES_DEVICES = `
  .device-health-box {
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    padding: 12px 14px;
    margin-bottom: 14px;
  }
  .dh-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .dh-title { font-size: 13px; font-weight: 600; color: var(--ink); margin-right: 8px; }
  .dh-summary { font-size: 12px; font-weight: 600; margin-right: 8px; }
  .dh-summary.is-bad { color: var(--danger); }
  .dh-summary.is-ok { color: var(--good); }
  .dh-sub { font-size: 11px; color: var(--muted); }
  .dh-list { margin-top: 8px; display: flex; flex-direction: column; gap: 3px; }
  .dh-member { font-size: 12.5px; font-weight: 600; color: var(--ink); margin-top: 7px; }
  .dh-dev {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--body);
    padding-left: 2px;
    overflow-wrap: anywhere;
  }
  .dh-ico {
    flex-shrink: 0;
    width: 15px;
    height: 15px;
    margin-top: 1.5px;
    border-radius: var(--r-pill);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    line-height: 1;
  }
  .dh-dev.is-ok .dh-ico { background: var(--good-bg); color: var(--good); }
  .dh-dev.is-warn .dh-ico { background: var(--warn-bg); color: var(--warn); }
  .dh-dev.is-bad .dh-ico { background: var(--danger-bg); color: var(--danger); }
  .dh-dev.is-idle .dh-ico { background: var(--surface-strong); color: var(--muted); }
  .dh-ago { color: var(--muted); font-size: 11px; }
  .dh-issue { color: var(--ink); }
  .dh-dev.is-bad .dh-issue { color: var(--danger); }
  .dh-issue.is-note, .dh-dev.is-bad .dh-issue.is-note { color: var(--muted); }
`;
