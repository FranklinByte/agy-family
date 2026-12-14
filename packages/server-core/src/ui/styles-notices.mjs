// Family notices: header button dot, one-line banner, reading page, and the admin publishing pane.

export const STYLES_NOTICES = `
  .notice-btn { position: relative; }
  .notice-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--r-pill);
    background: var(--primary);
    flex-shrink: 0;
  }
  .notice-dot[hidden] { display: none; }

  .callout.notice-banner {
    background: var(--primary-soft);
    border-color: color-mix(in srgb, var(--primary) 28%, var(--hairline));
    color: var(--ink);
    cursor: pointer;
  }
  .callout.notice-banner .callout-icon { color: var(--primary); }
  /* The "read" button sits right after the title, not at the far edge of a wide screen; only the ✕ stays right. */
  .notice-banner-text {
    flex: 0 1 auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .notice-banner-actions { display: flex; align-items: center; gap: 4px; flex: 1 0 auto; margin-left: 4px; }
  .notice-banner-actions [data-notice-dismiss] { margin-left: auto; }
  .notice-banner-actions .btn { height: 24px; padding: 0 9px; font-size: 11.5px; }
  .notice-banner-actions .btn-icon { width: 24px; padding: 0; }

  .modal-card.notice-modal { width: min(680px, 100%); }
  .notice-modal-sub { font-size: 12px; color: var(--muted); margin: -8px 0 14px; }
  .notice-list { display: flex; flex-direction: column; gap: 10px; }
  .notice-item {
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    padding: 13px 15px;
  }
  .notice-item.is-expired { opacity: 0.55; }
  .notice-item.is-pinned { border-color: color-mix(in srgb, var(--primary) 32%, var(--hairline)); }
  .notice-item.is-remind {
    border-color: color-mix(in srgb, var(--danger) 42%, var(--hairline));
    background: color-mix(in srgb, var(--danger-bg) 55%, var(--canvas-soft));
  }
  .notice-ack-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 14px; }
  .notice-close-btn { min-width: 108px; height: 34px; font-size: 13.5px; font-weight: 600; }
  .notice-quiet-btn {
    background: none;
    border: 0;
    padding: 4px 2px;
    font: inherit;
    font-size: 12px;
    color: var(--muted);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .notice-quiet-btn:hover { color: var(--body); }
  .notice-who-me { white-space: nowrap; }
  .notice-who { padding: 22px 6px 8px; text-align: center; }
  .notice-who-title { font-size: 15px; font-weight: 600; color: var(--ink); }
  .notice-who-desc { font-size: 12.5px; color: var(--body); margin: 6px auto 16px; max-width: 420px; line-height: 1.6; }
  .notice-who-list { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
  .notice-who-btn { height: 36px; padding: 0 14px; font-size: 13.5px; gap: 7px; }
  .notice-who-foot { margin-top: 18px; }
  .notice-admin-acks { font-size: 11.5px; color: var(--body); margin-top: 3px; overflow-wrap: anywhere; }
  .notice-admin-acks.is-unseen strong { color: var(--danger); }
  .notice-admin-acks.is-allseen strong { color: var(--good); }
  .notice-item-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .notice-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.4;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ntag.ntag-notice { background: var(--primary-soft); color: var(--primary); }
  .notice-meta { font-size: 11px; color: var(--muted); margin-top: 3px; }
  .notice-body {
    margin-top: 9px;
    font-size: 13px;
    line-height: 1.65;
    color: var(--body);
    overflow-wrap: anywhere;
  }
  .notice-body p { margin: 0 0 8px; }
  .notice-body .nb-h { font-weight: 700; color: var(--ink); margin: 12px 0 4px; line-height: 1.4; }
  .notice-body .nb-h1 { font-size: 15px; }
  .notice-body .nb-h2 { font-size: 13.5px; }
  .notice-body .nb-h3 { font-size: 13px; color: var(--body); }
  .notice-body > :first-child { margin-top: 0; }
  .notice-body > :last-child { margin-bottom: 0; }
  .notice-body ul, .notice-body ol { margin: 2px 0 8px; padding-left: 20px; }
  .notice-body li { margin: 2px 0; }
  .notice-body strong { color: var(--ink); font-weight: 700; }
  .notice-body blockquote { margin: 4px 0 8px; padding: 4px 10px; border-left: 3px solid var(--primary); background: var(--primary-soft); border-radius: 0 6px 6px 0; }
  .notice-body code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; background: var(--canvas-soft); border: 1px solid var(--hairline); border-radius: 4px; padding: 0 4px; }
  .notice-body hr { border: 0; border-top: 1px solid var(--hairline); margin: 10px 0; }
  .notice-expired-group { margin-top: 12px; }
  .notice-expired-group > summary { cursor: pointer; font-size: 12px; color: var(--muted); padding: 4px 2px; list-style-position: inside; }
  .notice-expired-group > summary:hover { color: var(--body); }
  .notice-expired-group .notice-list { margin-top: 8px; }
  .notice-body a, .notice-admin-preview a { color: var(--primary); text-decoration: underline; text-underline-offset: 2px; }
  .notice-empty {
    padding: 34px 12px;
    text-align: center;
    font-size: 12.5px;
    color: var(--muted);
    border: 1px dashed var(--hairline-strong);
    border-radius: var(--r-md);
  }
  .notice-foot { display: flex; justify-content: flex-end; margin-top: 14px; }

  .field textarea {
    width: 100%;
    min-height: 132px;
    padding: 9px 11px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font: inherit;
    font-size: 13px;
    line-height: 1.6;
    resize: vertical;
  }
  .field textarea:focus { border-color: var(--primary); outline: none; }
  .notice-count { font-size: 11px; color: var(--muted); float: right; font-weight: 400; }
  .notice-form-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .notice-admin-row { align-items: flex-start; }
  .notice-admin-title { font-weight: 600; color: var(--ink); font-size: 12.5px; overflow-wrap: anywhere; }
  .notice-admin-preview {
    margin-top: 3px;
    color: var(--body);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .notice-admin-actions { display: flex; gap: 6px; flex-shrink: 0; }

  @media (max-width: 640px) {
    .modal-card.notice-modal { padding: 16px 14px calc(18px + env(safe-area-inset-bottom, 0px)); }
    .notice-item { padding: 11px 12px; }
    .notice-admin-row { flex-direction: column; }
  }
`;
