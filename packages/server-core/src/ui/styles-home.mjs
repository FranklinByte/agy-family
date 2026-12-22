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
  main.shell { max-width: 1320px; width: 100%; margin-inline: auto; padding: 16px 20px 24px; gap: 14px; }
  .shell:not(.is-sub) .only-sub, .shell.is-sub .only-classic { display: none !important; }
  .only-sub:empty { display: none; }
  .shell .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }

  .hm-card, .hm-members, #homeRules > .hm-fold { background: var(--surface-card); border: 1px solid var(--hairline); border-radius: 14px; font-size: 14px; }
  .hm-alert { display: grid; gap: 3px; margin-bottom: 14px; padding: 12px 16px; border-radius: 12px; background: var(--warn-bg); line-height: 1.55; font-size: 14px; }
  .hm-link { border: 0; background: none; padding: 0; color: var(--muted); font-size: 12.5px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; white-space: nowrap; }
  .hm-link:hover { color: var(--ink); }
  .hm-note { color: var(--muted); font-size: 12.5px; line-height: 1.6; }
  .hm-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
  .hm-title h2, #homeStats h2 { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
  .hm-title > span, #homeStats h2 span { color: var(--muted); font-size: 12.5px; font-weight: 400; letter-spacing: 0; }
  #homeStats h2 span { margin-left: 10px; }
  .hm-bar { display: block; height: 6px; border-radius: 3px; background: var(--surface-strong); overflow: hidden; }
  .hm-bar > span { display: block; height: 100%; border-radius: 3px; background: var(--tone, var(--good)); }

  /* What is left for everyone */
  .hm-card { padding: 16px 20px 18px; }
  .hm-cars { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; margin-top: 10px; }
  .hm-car { min-width: 0; }
  .hm-car-top { display: flex; align-items: center; gap: 6px; }
  .hm-car-top svg { flex-shrink: 0; }
  .hm-car-left { margin-left: auto; color: var(--body); }
  .hm-car-left strong { font-size: 20px; font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; }
  .hm-car-left.is-warn strong, .hm-car-sub .is-warn { color: var(--warn); }
  .hm-car-bar { display: flex; height: 28px; margin: 6px 0 8px; border-radius: 8px; background: var(--surface-strong); overflow: hidden; }
  .hm-car-bar > span { display: flex; align-items: center; justify-content: center; min-width: 2px; overflow: hidden; border-right: 1.5px solid var(--surface-card); color: #fff; }
  .hm-car-bar > span[data-hm-open] { cursor: pointer; }
  .hm-car-bar > span[data-hm-open]:hover { filter: brightness(1.12); }
  .hm-car-bar em { font-style: normal; font-size: 12px; font-weight: 600; white-space: nowrap; padding: 0 2px; }
  .hm-car-bar .is-gone { background: repeating-linear-gradient(135deg, var(--muted-soft) 0 5px, transparent 5px 9px); color: var(--ink); }
  .hm-car-sub { display: flex; justify-content: space-between; gap: 4px 10px; flex-wrap: wrap; color: var(--muted); font-size: 12.5px; }

  /* Everyone: a row each, details open below the row */
  .hm-members { overflow: visible; }
  .hm-members-head { display: flex; align-items: center; justify-content: space-between; gap: 10px 16px; flex-wrap: wrap; padding: 14px 20px 12px; }
  .hm-members .range-popover { left: auto; right: 0; }
  .hm-ask { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 20px; background: var(--canvas-soft); border-top: 1px solid var(--hairline); }
  .hm-ask b { font-weight: 600; margin-right: 2px; }
  .hm-ask button { display: inline-flex; align-items: center; gap: 7px; min-height: 32px; padding: 0 12px; border: 1px solid var(--hairline-strong); border-radius: 8px; background: var(--surface-card); font-size: 13.5px; cursor: pointer; }
  .hm-ask button:hover { background: var(--hover); }
  .hm-people-head, .hm-person-row, .hm-skel-row { display: grid; grid-template-columns: minmax(230px, 1.5fr) minmax(130px, 1fr) minmax(130px, 1fr) minmax(130px, 0.85fr) minmax(130px, 0.85fr) 76px; gap: 24px; align-items: center; padding: 14px 20px; }
  .hm-people-head { color: var(--muted); font-size: 12.5px; padding-block: 8px; border-block: 1px solid var(--hairline); }
  .hm-people-head span { display: inline-flex; align-items: center; gap: 5px; }
  .hm-people ul { list-style: none; }
  .hm-person + .hm-person { border-top: 1px solid var(--hairline); }
  .hm-person-row { cursor: pointer; }
  .hm-person-row:hover { background: var(--hover); }
  .hm-person:last-child:not(.is-open) > :last-child { border-radius: 0 0 13px 13px; }
  .hm-person.is-me { background: var(--me-bg); }
  .hm-person.is-open { background: var(--canvas-soft); }
  .hm-who { min-width: 0; }
  .hm-name { display: flex; align-items: center; gap: 4px 7px; flex-wrap: wrap; min-width: 0; font-size: 15px; }
  .hm-name b { font-weight: 650; overflow-wrap: anywhere; }
  .hm-name .ntag { padding: 1px 7px; font-size: 11.5px; letter-spacing: 0; }
  .hm-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 10px; margin-top: 3px; padding-left: 16px; color: var(--muted); font-size: 12.5px; }
  .hm-sub .is-good { color: var(--good); }
  .hm-sub .is-warn { color: var(--warn); }
  .hm-sub .ver-quiet { font-size: 12px; color: var(--muted); }
  .hm-sub .ntag { padding: 1px 7px; font-size: 11.5px; letter-spacing: 0; }
  .hm-live::before { content: ''; display: inline-block; width: 7px; height: 7px; margin-right: 6px; border-radius: 50%; background: var(--muted-soft); vertical-align: 1px; }
  .hm-live.is-online { color: var(--good); }
  .hm-live.is-online::before { background: var(--good); }
  .hm-live.is-idle::before { background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted-soft); }
  .hm-cell { --tone: var(--good); min-width: 0; font-variant-numeric: tabular-nums; }
  .hm-cell.is-warn { --tone: var(--warn); }
  .hm-cell.is-over { --tone: var(--danger); }
  .hm-cell-top { display: flex; align-items: baseline; gap: 4px; margin-bottom: 6px; white-space: nowrap; }
  .hm-cell-top b { font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
  .hm-cell-top small { color: var(--muted); font-size: 12.5px; }
  .hm-cell-top span { margin-left: auto; color: var(--body); font-size: 12.5px; }
  .hm-cell.is-warn b, .hm-cell.is-over b, .hm-cell.is-warn .hm-cell-top span, .hm-cell.is-over .hm-cell-top span { color: var(--tone); }
  .hm-cell-fam { display: none; }
  .hm-use { min-width: 0; font-variant-numeric: tabular-nums; }
  .hm-use b { display: block; font-size: 14.5px; font-weight: 600; }
  .hm-use small { color: var(--muted); font-size: 12.5px; }
  .hm-open { justify-self: end; gap: 3px; height: 32px; padding: 0 8px 0 12px; font-size: 13px; white-space: nowrap; }
  .hm-person-row:hover .hm-open { border-color: var(--ink); }
  .hm-person.is-open .hm-chev { transform: rotate(180deg); }
  .hm-skel-row { grid-template-columns: 1.5fr 1fr 1fr; border-top: 1px solid var(--hairline); }

  /* My row: whether it will last, and my devices */
  .hm-mine { --tone: var(--good); margin: 0 20px 14px; border: 1px solid var(--hairline); border-radius: 10px; background: var(--surface-card); }
  .hm-mine.is-warn { --tone: var(--warn); }
  .hm-mine.is-over { --tone: var(--danger); }
  .hm-verdict { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 12px; padding: 11px 16px; line-height: 1.55; }
  .hm-verdict b { font-size: 15.5px; font-weight: 650; color: var(--tone); }
  .hm-verdict > span { color: var(--body); }
  .hm-verdict .hm-link { margin-left: auto; }
  .hm-mine > .hm-fold { border-top: 1px solid var(--hairline); }
  .hm-mine > .hm-fold > summary { padding: 10px 16px; font-weight: 500; }

  /* The details themselves are the upstream panel, a size larger here */
  .hm-detail { padding: 2px 20px 18px; zoom: 1.12; cursor: default; }
  .hm-detail:empty { display: none; }
  .hm-detail .detail-grid { gap: 10px; }

  .hm-fold > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px; padding: 13px 16px; font-weight: 600; }
  .hm-fold > summary::-webkit-details-marker { display: none; }
  .hm-fold-head { display: inline-flex; align-items: center; gap: 8px; }
  .hm-fold-side { margin-left: auto; color: var(--muted); font-weight: 400; font-size: 12.5px; text-align: right; }
  .hm-chev { color: var(--muted); transition: transform 0.16s ease; }
  .hm-fold[open] > summary .hm-chev { transform: rotate(180deg); }
  .hm-fold-body { padding: 0 16px 16px; }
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


  /* When it was used, and on what */
  #homeStats { margin-top: 8px; }
  .hm-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin-top: 10px; background: var(--surface-card); border: 1px solid var(--hairline); border-radius: 14px; }
  .hm-stats > div { padding: 13px 20px; min-width: 0; }
  .hm-stats > div + div { border-left: 1px solid var(--hairline); }
  .hm-stats span, .hm-stats small { display: block; color: var(--muted); font-size: 12.5px; }
  .hm-stats b { display: block; font-size: 21px; font-weight: 650; letter-spacing: -0.015em; font-variant-numeric: tabular-nums; }
  .hm-charts { display: grid; grid-template-columns: minmax(0, 1.75fr) minmax(0, 1fr); gap: 14px; align-items: start; }
  .hm-charts-col { display: grid; gap: 14px; min-width: 0; }
  .hm-charts .panel-card { border-radius: 14px; }
  .hm-charts .panel-body { padding: 16px 20px; }
  .hm-charts .panel-head { padding: 12px 20px; }
  .hm-charts .svg-chart { max-height: 210px; }
  .hm-days { display: flex; gap: 14px; height: 190px; }
  .hm-day { flex: 1 1 0; min-width: 0; max-width: 110px; display: flex; flex-direction: column; justify-content: flex-end; align-items: stretch; text-align: center; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .hm-day-num { color: var(--ink); margin-bottom: 4px; }
  .hm-day-bar { display: flex; flex-direction: column; border-radius: 5px; overflow: hidden; max-height: calc(100% - 44px); }
  .hm-day-bar span { min-height: 1px; }
  .hm-day-lbl { margin-top: 6px; }
  .hm-day.is-ahead { opacity: 0.55; }
  .hm-day.is-ahead .hm-day-bar { height: 2px !important; background: var(--surface-strong); }
  .hm-day.is-today .hm-day-lbl { color: var(--ink); font-weight: 600; }
  .hm-legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 14px; font-size: 12.5px; color: var(--body); }
  .hm-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .hm-rules dt { font-weight: 600; margin-top: 12px; }
  .hm-rules dt:first-child { margin-top: 0; }
  .hm-rules dd { color: var(--body); line-height: 1.65; max-width: 72ch; }

  .shell.is-fetching #homePeople, .shell.is-fetching #homeStats { opacity: 0.56; }
  #homePeople, #homeStats { transition: opacity 0.16s ease; }

  @media (max-width: 1100px) {
    .hm-people-head, .hm-person-row { grid-template-columns: minmax(210px, 1.4fr) minmax(120px, 1fr) minmax(120px, 1fr) minmax(120px, 0.9fr) 76px; gap: 18px; }
    .hm-people-head span:nth-child(5), .hm-use.is-model { display: none; }
    .hm-charts { grid-template-columns: minmax(0, 1fr); }
  }
  @media (max-width: 820px) {
    .hm-cars { grid-template-columns: minmax(0, 1fr); gap: 16px; }
    .hm-people-head { display: none; }
    .hm-people ul { border-top: 1px solid var(--hairline); }
    .hm-person-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px 20px; }
    .hm-who { grid-column: 1 / -1; padding-right: 84px; }
    .hm-open { position: absolute; right: 16px; margin-top: 0; }
    .hm-person { position: relative; }
    .hm-person-row .hm-open { top: 14px; height: 36px; }
    .hm-use.is-model { display: block; }
    .hm-cell-fam { display: inline-flex; align-self: center; margin-right: 3px; }
    .hm-stats { grid-template-columns: 1fr 1fr; }
    .hm-stats > div:nth-child(3) { border-left: 0; }
    .hm-stats > div:nth-child(n+3) { border-top: 1px solid var(--hairline); }
    .hm-members .range-popover { left: 0; right: auto; }
  }
  @media (max-width: 620px) {
    .topbar { padding: 8px 14px; flex-wrap: nowrap; }
    .topbar .header-actions { flex-wrap: nowrap; width: auto; }
    .top-fresh .top-fresh-txt { display: none; }
    .brand-title { overflow-wrap: anywhere; }
    main.shell { padding: 12px 12px 20px; gap: 12px; }
    .hm-card { padding: 14px 16px 16px; }
    .hm-members-head { padding: 12px 16px; }
    .hm-person-row { padding: 14px 16px; }
    .hm-ask { padding: 10px 16px; }
    .hm-ask button { min-height: 40px; }
    .hm-mine { margin: 0 12px 12px; }
    .hm-detail { padding: 0 8px 14px; zoom: 1.06; }
    .hm-charts .panel-head, .hm-charts .panel-body { padding-inline: 16px; }
    .hm-days { gap: 6px; }
    .hm-day { font-size: 11px; }
    .hm-ask .hm-note { display: none; }
    .hm-stats > div { padding: 11px 16px; }
  }
  @media (prefers-reduced-motion: reduce) { .hm-chev, #homePeople, #homeStats { transition: none; } }
`;
