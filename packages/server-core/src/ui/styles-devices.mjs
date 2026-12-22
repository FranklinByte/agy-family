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
  .dh-member { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .dh-member .btn { height: 22px; padding: 0 8px; font-size: 11px; font-weight: 500; }
  .dh-req { font-size: 11px; font-weight: 400; color: var(--warn); }
  #adminQuotaAudit { margin-top: 10px; }
  .qa-list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
  .qa-item { border: 1px solid var(--hairline); border-radius: 8px; padding: 7px 10px; background: var(--surface, transparent); }
  .qa-members { margin: 6px 0 8px; }
  .qa-member-table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 4px; }
  .qa-member-table th, .qa-member-table td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--hairline-soft, var(--hairline)); }
  .qa-member-table th { color: var(--muted); font-weight: 600; }
  .qa-member-table tr.is-flag td:first-child { color: var(--warn); font-weight: 600; }
  .qa-item summary { cursor: pointer; font-size: 12.5px; color: var(--ink); }
  .qa-item.is-waiting { opacity: 0.8; }
  .qa-item.is-cleared { opacity: 0.6; }
  .qa-solid { color: var(--good); font-weight: 600; }
  .qa-open { color: var(--warn); font-weight: 600; }
  .qa-body { margin-top: 6px; display: flex; flex-direction: column; gap: 4px; align-items: flex-start; }
  .qa-person { width: 100%; }
  .qa-name { font-size: 12px; font-weight: 600; color: var(--ink); }
  .ev-text { font-size: 12.5px; color: var(--body); line-height: 1.65; margin-top: 6px; }
  .ev-text.is-warn { color: var(--warn); }
  .ev-item { border: 1px solid var(--hairline); border-radius: 8px; padding: 9px 12px; margin-top: 8px; background: var(--surface-card); }
  .ev-item.is-bad { border-color: var(--danger); }
  .ev-item > summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--ink); }
  .ev-item h5 { font-size: 12.5px; font-weight: 600; margin: 12px 0 4px; color: var(--ink); }
  .ev-quote { font-size: 12px; background: var(--canvas-soft); border-left: 3px solid var(--danger); padding: 6px 10px; margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .ev-scroll { max-height: 250px; overflow: auto; border: 1px solid var(--hairline-soft); border-radius: 6px; }
  #pane-evidence table { width: 100%; min-width: 0; border-collapse: collapse; font-size: 12.5px; }
  #pane-evidence th, #pane-evidence td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--hairline-soft); vertical-align: top; }
  #pane-evidence th { color: var(--muted); font-weight: 500; background: var(--surface-card); }
  #pane-evidence td.mono { white-space: nowrap; }
  #pane-evidence tr.is-flag td { background: var(--warn-bg); }
  .ev-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  .ver-quiet { font-size: 11px; color: var(--muted); letter-spacing: 0.01em; }
  .dh-errs { margin-top: 3px; }
  .dh-errs summary { cursor: pointer; color: var(--body); font-size: 11.5px; }
  .dh-err { font-size: 11.5px; color: var(--body); margin-top: 3px; padding-left: 10px; border-left: 2px solid var(--hairline-strong); }
  .dh-err-st { font-size: 10.5px; color: var(--muted); overflow-wrap: anywhere; }
  .dh-dev .dh-report-btn { height: 20px; padding: 0 7px; font-size: 11px; margin-left: 6px; vertical-align: 1px; }
  /* Opened from inside the management console, so it must sit above it. */
  #diagOverlay { z-index: 60; }
  .modal-card.diag-modal { width: min(820px, 100%); }
  .diag-sub { font-size: 12px; color: var(--muted); margin: -8px 0 10px; }
  .diag-text {
    font-size: 11.5px;
    line-height: 1.5;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 10px 12px;
    max-height: 60vh;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--ink);
  }
`;
