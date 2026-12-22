// Styles of the page members land on (script-home.mjs) and of the slimmer header.

export const STYLES_HOME = `
  /* Header: name, freshness, notices; the rest is in the menu */
  .topbar { padding: 8px 20px; }
  .topbar .brand-cluster { flex-wrap: nowrap; }
  .top-fresh { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12.5px; white-space: nowrap; }
  .top-fresh .icon-refresh { color: var(--muted); }
  .top-menu { position: relative; }
  .top-menu > summary { list-style: none; cursor: pointer; }
  .top-menu > summary::-webkit-details-marker { display: none; }
  .top-menu-box { position: absolute; right: 0; top: calc(100% + 6px); z-index: 60; width: 232px; padding: 6px; background: var(--surface-card); border: 1px solid var(--hairline-strong); border-radius: var(--r-lg); box-shadow: 0 12px 32px rgba(20, 20, 18, 0.16); display: grid; gap: 2px; }
  .top-menu-box > .btn, .top-menu-box > .version-pill { justify-content: flex-start; width: 100%; border: 0; background: none; box-shadow: none; border-radius: var(--r-sm); padding: 8px 10px; font-size: 13.5px; font-family: var(--font-sans); color: var(--ink); text-align: left; text-decoration: none; height: auto; }
  .top-menu-box > .btn:hover, .top-menu-box > .version-pill:hover { background: var(--hover); }
  .top-menu-box > .version-pill::before { content: '版本 '; white-space: pre; }
  .top-menu-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; font-size: 13.5px; }
  #myStatusBanner { display: none !important; }
  main.shell { max-width: 1180px; width: 100%; margin-inline: auto; }

  /* Layout: my answer on the left, everyone on the right; one column on a phone, in the same order */
  #home { font-size: 14px; }
  .hm-grid { display: grid; grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); gap: 16px; align-items: start; }
  .hm-main { display: grid; gap: 12px; }
  .hm-me, .hm-card, .hm-main > .hm-fold { background: var(--surface-card); border: 1px solid var(--hairline); border-radius: 14px; }
  .hm-alert { display: grid; gap: 3px; margin-bottom: 12px; padding: 12px 16px; border-radius: 12px; background: var(--warn-bg); line-height: 1.55; }
  .hm-link { border: 0; background: none; padding: 0; color: var(--muted); font-size: 12.5px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .hm-link:hover { color: var(--ink); }
  .hm-note { color: var(--muted); font-size: 12.5px; line-height: 1.6; }
  #home .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  #home svg { flex-shrink: 0; }

  .hm-me { padding: 20px 20px 6px; }
  .hm-me-who { display: flex; align-items: center; gap: 7px; font-size: 13px; color: var(--body); margin-bottom: 10px; }
  .hm-me-who .hm-link { margin-left: auto; }
  .hm-me h2 { font-size: 23px; line-height: 1.3; font-weight: 650; letter-spacing: -0.01em; text-wrap: balance; }
  .hm-me.is-warn h2 { color: var(--warn); }
  .hm-me.is-over h2 { color: var(--danger); }
  .hm-me > p { color: var(--body); margin-top: 6px; line-height: 1.6; }
  .hm-me.is-pick { padding-bottom: 20px; }
  .hm-picks { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .hm-picks button { display: inline-flex; align-items: center; gap: 7px; min-height: 40px; padding: 0 14px; border: 1px solid var(--hairline-strong); border-radius: 10px; background: var(--surface-card); font-size: 14px; cursor: pointer; }
  .hm-picks button:hover { background: var(--hover); }
  .hm-mines { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin: 18px 0 16px; }
  .hm-mine { --tone: var(--good); min-width: 0; }
  .hm-mine.is-warn { --tone: var(--warn); }
  .hm-mine.is-over { --tone: var(--danger); }
  .hm-mine-name { display: flex; align-items: center; gap: 6px; font-weight: 600; }
  .hm-mine-left { display: flex; align-items: baseline; gap: 5px; margin: 2px 0 8px; color: var(--body); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .hm-mine-left span { font-size: 12.5px; color: var(--muted); }
  .hm-mine-left b { font-size: 34px; line-height: 1.15; font-weight: 650; letter-spacing: -0.02em; color: var(--ink); }
  .hm-mine.is-warn b, .hm-mine.is-over b { color: var(--tone); }
  .hm-mine-left i { font-style: normal; font-size: 16px; }
  .hm-mine-sub { font-size: 12.5px; color: var(--muted); margin-top: 7px; line-height: 1.5; }
  .hm-bar { display: block; height: 8px; border-radius: 4px; background: var(--surface-strong); overflow: hidden; }
  .hm-bar > span { display: block; height: 100%; border-radius: 4px; background: var(--tone, var(--good)); }

  .hm-fold > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 13px 16px; font-weight: 600; }
  .hm-fold > summary::-webkit-details-marker { display: none; }
  .hm-fold-head { display: inline-flex; align-items: center; gap: 8px; }
  .hm-fold-side { margin-left: auto; color: var(--muted); font-weight: 400; font-size: 12.5px; text-align: right; }
  .hm-chev { color: var(--muted); transition: transform 0.16s ease; }
  .hm-fold[open] > summary .hm-chev { transform: rotate(180deg); }
  .hm-fold-body { padding: 0 16px 16px; }
  .hm-me > .hm-fold { margin: 0 -20px; border-top: 1px solid var(--hairline); }
  .hm-me > .hm-fold > summary { padding: 13px 20px; font-weight: 500; }
  .hm-me > .hm-fold > .hm-fold-body { padding: 0 20px 14px; }
  .hm-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted-soft); }
  .hm-dot.is-ok { background: var(--good); }
  .hm-dot.is-warn { background: var(--warn); }
  .hm-devs { list-style: none; display: grid; gap: 14px; margin-bottom: 10px; }
  .hm-dev-top { display: flex; align-items: baseline; gap: 8px; }
  .hm-dev-top .mono { color: var(--muted); font-size: 12px; }
  .hm-dev-seen { margin-left: auto; color: var(--muted); font-size: 12.5px; }
  .hm-facts { display: flex; flex-wrap: wrap; gap: 3px 14px; margin-top: 4px; font-size: 13px; color: var(--body); }
  .hm-facts span::before { content: '✓ '; color: var(--good); }
  .hm-facts span.is-warn { color: var(--warn); }
  .hm-facts span.is-warn::before { content: '! '; color: var(--warn); font-weight: 700; }
  .hm-facts span.is-idle::before { content: '– '; color: var(--muted); }
  .hm-fix { margin-top: 8px; padding: 10px 12px; border-radius: 10px; background: var(--warn-bg); display: grid; gap: 4px; font-size: 13px; line-height: 1.55; }
  .hm-fix.is-info { background: var(--hover); color: var(--body); }
  .hm-fix.is-info b { font-weight: 500; color: var(--ink); }
  .hm-cmd { justify-self: start; margin-top: 4px; padding: 7px 12px; border: 1px solid var(--hairline-strong); border-radius: 8px; background: var(--surface-card); font-size: 12.5px; cursor: pointer; }
  .hm-cmd:hover { border-color: var(--ink); }

  .hm-cars { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; padding: 18px 20px 20px; }
  .hm-car { min-width: 0; }
  .hm-car-top { display: flex; align-items: center; gap: 6px; }
  .hm-car-left { margin-left: auto; color: var(--body); }
  .hm-car-left strong { font-size: 17px; font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; }
  .hm-car-left.is-warn strong, .hm-car-sub .is-warn { color: var(--warn); }
  .hm-car-bar { display: flex; height: 26px; margin: 8px 0; border-radius: 8px; background: var(--surface-strong); overflow: hidden; }
  .hm-car-bar > span { display: flex; align-items: center; justify-content: center; min-width: 2px; overflow: hidden; border-right: 1.5px solid var(--surface-card); color: #fff; }
  .hm-car-bar em { font-style: normal; font-size: 11.5px; font-weight: 600; white-space: nowrap; padding: 0 6px; }
  .hm-car-bar .is-gone { background: repeating-linear-gradient(135deg, var(--muted-soft) 0 5px, transparent 5px 9px); color: var(--ink); }
  .hm-car-sub { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; color: var(--muted); font-size: 12.5px; }

  .hm-people { border-top: 1px solid var(--hairline); }
  .hm-people-head, .hm-person-row { display: grid; grid-template-columns: minmax(120px, 1.3fr) minmax(90px, 1fr) minmax(90px, 1fr) 96px; gap: 20px; align-items: center; width: 100%; padding: 11px 20px; text-align: left; }
  .hm-people-head { color: var(--muted); font-size: 12.5px; padding-bottom: 5px; }
  .hm-people ul { list-style: none; padding-bottom: 6px; }
  .hm-person + .hm-person { border-top: 1px solid var(--hairline-soft); }
  .hm-person-row { border: 0; background: none; cursor: pointer; font-size: 14px; }
  .hm-person-row:hover { background: var(--hover); }
  .hm-person.is-me { background: var(--me-bg); }
  .hm-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .hm-name b { font-weight: 600; overflow-wrap: anywhere; }
  .hm-name small { flex-shrink: 0; font-size: 11.5px; color: var(--muted); border: 1px solid var(--hairline-strong); border-radius: 5px; padding: 0 5px; }
  .hm-cell { --tone: var(--good); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .hm-cell.is-warn { --tone: var(--warn); }
  .hm-cell.is-over { --tone: var(--danger); }
  .hm-cell b { font-weight: 600; }
  .hm-cell.is-warn b, .hm-cell.is-over b { color: var(--tone); }
  .hm-cell small { color: var(--muted); margin-left: 4px; font-size: 12.5px; }
  .hm-cell .hm-bar { height: 5px; margin-top: 5px; }
  .hm-cell-fam { display: none; }
  .hm-status { justify-self: end; color: var(--muted); font-size: 12.5px; white-space: nowrap; }
  .hm-status.is-ok { color: var(--good); }
  .hm-status.is-over { color: var(--danger); font-weight: 600; }
  .hm-person-more { padding: 2px 20px 14px 37px; display: grid; gap: 5px; color: var(--body); font-size: 13px; line-height: 1.6; justify-items: start; }

  .hm-tabs { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--surface-strong); margin-bottom: 12px; }
  .hm-tabs button { border: 0; background: none; padding: 5px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; }
  .hm-tabs .on { background: var(--surface-card); font-weight: 600; }
  .hm-days { display: flex; gap: 10px; height: 170px; }
  .hm-day { flex: 1 1 0; min-width: 0; max-width: 72px; display: flex; flex-direction: column; justify-content: flex-end; align-items: stretch; text-align: center; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .hm-day-num { color: var(--ink); margin-bottom: 4px; }
  .hm-day-bar { display: flex; flex-direction: column; border-radius: 5px; overflow: hidden; max-height: calc(100% - 42px); }
  .hm-day-bar span { min-height: 1px; }
  .hm-day-lbl { margin-top: 6px; }
  .hm-day.is-today .hm-day-lbl { color: var(--ink); font-weight: 600; }
  .hm-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 12px 0 6px; font-size: 12.5px; color: var(--body); }
  .hm-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .hm-rules dt { font-weight: 600; margin-top: 12px; }
  .hm-rules dt:first-child { margin-top: 0; }
  .hm-rules dd { color: var(--body); line-height: 1.65; max-width: 64ch; }

  /* The dashboard as it was, folded */
  .full-board { margin-top: 16px; }
  .full-board > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 8px; padding: 10px 4px; color: var(--muted); font-size: 13.5px; }
  .full-board > summary::-webkit-details-marker { display: none; }
  .full-board > summary:hover { color: var(--ink); }
  .full-board > summary .hm-chev { transition: transform 0.16s ease; }
  .full-board[open] > summary .hm-chev { transform: rotate(180deg); }
  .full-board > section + section { margin-top: 14px; }
  .full-board .mq-row { column-gap: 12px; }
  .full-board .header-controls { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 12px; }

  @media (max-width: 900px) {
    .hm-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  }
  @media (max-width: 620px) {
    .topbar { padding: 8px 14px; flex-wrap: nowrap; }
    .topbar .header-actions { flex-wrap: nowrap; width: auto; }
    .top-fresh .top-fresh-txt { display: none; }
    .brand-title { overflow-wrap: anywhere; }
    main.shell { padding-inline: 12px; }
    .hm-me { padding: 18px 16px 4px; }
    .hm-me > .hm-fold { margin: 0 -16px; }
    .hm-me > .hm-fold > summary, .hm-me > .hm-fold > .hm-fold-body { padding-inline: 16px; }
    .hm-mines { gap: 16px; }
    .hm-mine-left b { font-size: 31px; }
    .hm-cars { grid-template-columns: minmax(0, 1fr); gap: 16px; padding: 16px; }
    .hm-people-head { grid-template-columns: 1fr; padding: 12px 16px 4px; }
    .hm-people-head span:not(:first-child) { display: none; }
    .hm-person-row { grid-template-columns: 1fr 1fr; gap: 6px 16px; padding: 12px 16px; }
    .hm-name { grid-column: 1; }
    .hm-status { grid-column: 2; grid-row: 1; }
    .hm-cell-fam { display: inline-flex; vertical-align: -2px; margin-right: 5px; }
    .hm-person-more { padding: 0 16px 14px; }
    .hm-days { gap: 6px; }
  }
  @media (prefers-reduced-motion: reduce) { .hm-chev { transition: none; } }
`;
