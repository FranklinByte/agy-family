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
  main.shell { max-width: 1760px; width: 100%; margin-inline: auto; padding: 12px 20px 10px; gap: 12px; }
  .shell:not(.is-sub) .only-sub, .shell.is-sub .only-classic { display: none !important; }
  .only-sub:empty { display: none; }
  .shell .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }

  .hm-card, .hm-members, .hm-member, #homeRules > .hm-fold { background: var(--surface-card); border: 1px solid var(--hairline); border-radius: 12px; font-size: 14px; }
  .hm-alert { display: grid; gap: 3px; margin-bottom: 12px; padding: 10px 16px; border-radius: 12px; background: var(--warn-bg); line-height: 1.55; font-size: 14px; }
  .hm-alert.is-bad { background: var(--danger-bg); }
  .hm-alert.is-bad > b { color: var(--danger); }
  .hm-alert-act { display: flex; gap: 8px; margin-top: 6px; }
  .hm-link { border: 0; background: none; padding: 0; color: var(--muted); font-size: 12.5px; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; white-space: nowrap; }
  .hm-link:hover { color: var(--ink); }
  .hm-note { color: var(--muted); font-size: 12.5px; line-height: 1.6; }
  .hm-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
  .hm-title h2 { font-size: 15.5px; font-weight: 650; letter-spacing: -0.01em; }
  .hm-title > span { color: var(--muted); font-size: 12.5px; }
  .hm-bar { display: block; height: 5px; border-radius: 3px; background: var(--surface-strong); overflow: hidden; }
  .hm-bar > span { display: block; height: 100%; border-radius: 3px; background: var(--tone, var(--good)); }

  /* What is left for everyone: a line and a bar for each pool */
  .hm-card { padding: 9px 18px 13px; }
  .hm-cars { display: grid; grid-template-columns: 1fr 1fr; gap: 32px; }
  .hm-car { min-width: 0; }
  .hm-car-top { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 7px; margin-bottom: 5px; }
  .hm-car-top > svg { flex-shrink: 0; align-self: center; }
  .hm-car-left { margin-left: 6px; color: var(--body); font-size: 13.5px; }
  .hm-car-left i { font-style: normal; }
  .hm-car-left strong { font-size: 19px; font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; }
  .hm-car-left.is-warn strong, .hm-car-sub .is-warn { color: var(--warn); }
  .hm-car-sub { margin-left: auto; display: flex; flex-wrap: wrap; gap: 0 14px; color: var(--muted); font-size: 12.5px; }
  .hm-car-bar { display: flex; height: 24px; border-radius: 7px; background: var(--surface-strong); overflow: hidden; }
  .hm-car-bar > span { display: flex; align-items: center; justify-content: center; min-width: 2px; overflow: hidden; border-right: 1.5px solid var(--surface-card); color: #fff; }
  .hm-car-bar > span[data-hm-open] { cursor: pointer; }
  .hm-car-bar > span[data-hm-open]:hover { filter: brightness(1.12); }
  .hm-car-bar em { font-style: normal; font-size: 12px; font-weight: 600; white-space: nowrap; padding: 0 2px; }
  .hm-car-bar .is-gone { background: repeating-linear-gradient(135deg, var(--muted-soft) 0 5px, transparent 5px 9px); color: var(--ink); }

  /* Members on the left, everything else on the right; one column when there is no room for two */
  .hm-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; }
  .hm-left, .hm-all { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
  .hm-right { min-width: 0; }
  .hm-right[data-part] .hm-all > * { min-width: 0; }
  .shell.has-member .hm-all { display: none; }
  .shell:not(.is-sub) .hm-all { display: grid; }
  @media (min-width: 1200px) {
    .hm-layout { grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr); }
  }

  /* Everyone: a row each. How a row is laid out depends on the width of the list, not of the window. */
  .hm-members { overflow: visible; }
  #homePeople { container-type: inline-size; }
  .hm-members-head { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; padding: 9px 18px; }
  .hm-members .range-popover { left: auto; right: 0; }
  .hm-ask { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; padding: 7px 18px; background: var(--canvas-soft); border-top: 1px solid var(--hairline); }
  .hm-ask b { font-weight: 600; margin-right: 2px; white-space: nowrap; }
  .hm-ask button { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; min-height: 28px; padding: 0 10px; border: 1px solid var(--hairline-strong); border-radius: 8px; background: var(--surface-card); font-size: 13px; cursor: pointer; }
  .hm-ask button:hover { background: var(--hover); }
  .hm-people-head, .hm-person-row, .hm-skel-row { display: grid; grid-template-columns: minmax(286px, 1.9fr) minmax(136px, 1fr) minmax(136px, 1fr) minmax(108px, 0.8fr) minmax(120px, 0.9fr) 76px; gap: 17px; align-items: center; padding: 9px 18px; }
  .hm-people-head { color: var(--muted); font-size: 12.5px; padding-block: 5px; border-block: 1px solid var(--hairline); }
  .hm-people-head span { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .hm-people ul { list-style: none; }
  .hm-person { position: relative; display: flow-root; }
  .hm-person:last-child { border-radius: 0 0 11px 11px; }
  .hm-person + .hm-person { border-top: 1px solid var(--hairline); }
  .hm-person-row { cursor: pointer; }
  .hm-person-row:hover { background: var(--hover); }
  .hm-person:last-child > :last-child { border-radius: 0 0 11px 11px; }
  /* Colour means one thing here: this member's figures are the ones being shown. "You" is only a tag. */
  .hm-person.is-open { background: color-mix(in srgb, var(--who) 15%, var(--surface-card)); box-shadow: inset 5px 0 0 var(--who); }
  .hm-person.is-open .hm-open { background: var(--who); border-color: var(--who); color: #fff; }
  .hm-person.is-open .hm-open .hm-chev { color: #fff; }
  .hm-who { min-width: 0; }
  .hm-name { display: flex; align-items: center; gap: 3px 7px; flex-wrap: wrap; min-width: 0; font-size: 14.5px; }
  .hm-name b { font-weight: 650; overflow-wrap: anywhere; }
  .hm-name .ntag, .hm-sub .ntag { padding: 0 7px; font-size: 11.5px; letter-spacing: 0; }
  .hm-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 1px 9px; margin-top: 2px; padding-left: 16px; color: var(--muted); font-size: 12.5px; }
  .hm-sub .is-good { color: var(--good); }
  .hm-sub .is-warn { color: var(--warn); }
  .hm-sub .ver-quiet { font-size: 12px; color: var(--muted); }
  .hm-live::before { content: ''; display: inline-block; width: 7px; height: 7px; margin-right: 6px; border-radius: 50%; background: var(--muted-soft); vertical-align: 1px; }
  .hm-live.is-online { color: var(--good); }
  .hm-live.is-online::before { background: var(--good); }
  .hm-live.is-idle::before { background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted-soft); }
  .hm-cell { --tone: var(--good); min-width: 0; font-variant-numeric: tabular-nums; }
  .hm-cell.is-warn { --tone: var(--warn); }
  .hm-cell.is-over { --tone: var(--danger); }
  .hm-cell-top { display: flex; align-items: baseline; gap: 4px; margin-bottom: 4px; white-space: nowrap; }
  .hm-cell-top b { font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
  .hm-cell-top small { color: var(--muted); font-size: 12.5px; }
  .hm-cell-top span { margin-left: auto; color: var(--body); font-size: 12.5px; }
  .hm-cell.is-warn b, .hm-cell.is-over b, .hm-cell.is-warn .hm-cell-top span, .hm-cell.is-over .hm-cell-top span { color: var(--tone); }
  .hm-cell-fam { display: none; }
  .hm-use { min-width: 0; font-variant-numeric: tabular-nums; }
  .hm-use b { display: block; font-size: 14px; font-weight: 600; }
  .hm-use small { color: var(--muted); font-size: 12.5px; }
  .hm-open { justify-self: end; gap: 2px; height: 30px; padding: 0 6px 0 11px; font-size: 13px; white-space: nowrap; }
  .hm-person-row:hover .hm-open { border-color: var(--ink); }
  .hm-person.is-open .hm-open .hm-chev { transform: rotate(180deg); }
  .hm-skel-row { grid-template-columns: 1.5fr 1fr 1fr; border-top: 1px solid var(--hairline); }
  @container (max-width: 1000px) {
    .hm-people-head, .hm-person-row { grid-template-columns: minmax(228px, 1.6fr) minmax(116px, 1fr) minmax(116px, 1fr) minmax(114px, 0.9fr) 76px; gap: 13px; }
    .hm-people-head span:nth-child(5), .hm-use.is-model, .hm-os { display: none; }
    .hm-cell-top { gap: 3px; }
    .hm-cell-top b { font-size: 15px; }
  }
  @container (max-width: 660px) {
    .hm-people-head { display: none; }
    .hm-person-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 7px 22px; padding: 10px 14px; }
    .hm-who { grid-column: 1 / -1; padding-right: 74px; }
    .hm-open { position: absolute; right: 14px; top: 11px; height: 34px; }
    .hm-cell-fam { display: inline-flex; align-self: center; margin-right: 2px; }
    .hm-cell-top { margin-bottom: 3px; }
    .hm-use { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 8px; }
    .hm-use b { font-size: 13px; }
    .hm-use:not(.is-model) b::after { content: ' Tokens'; font-weight: 400; color: var(--muted); }
  }

  /* My row: whether it will last and my devices, on one line */
  .hm-mine { --tone: var(--good); display: flex; flex-wrap: wrap; margin: 0 18px 10px; border: 1px solid var(--hairline); border-radius: 9px; background: var(--surface-card); }
  .hm-mine.is-warn { --tone: var(--warn); }
  .hm-mine.is-over { --tone: var(--danger); }
  .hm-verdict { flex: 1 1 340px; display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 10px; padding: 7px 14px; line-height: 1.5; }
  .hm-verdict b { font-size: 14.5px; font-weight: 650; color: var(--tone); }
  .hm-verdict > span { color: var(--body); font-size: 13.5px; }
  .hm-verdict .hm-link { margin-left: auto; }
  .hm-mine > .hm-fold { flex: 0 1 auto; border-left: 1px solid var(--hairline); }
  .hm-mine > .hm-fold[open] { flex: 1 1 100%; border-left: 0; border-top: 1px solid var(--hairline); }
  .hm-mine > .hm-fold > summary { padding: 7px 14px; font-weight: 500; font-size: 13.5px; }

  /* Whose figures the right column shows */
  .shell .hm-view { display: none; }
  .hm-view > span { color: var(--muted); font-size: 12.5px; margin-right: 2px; white-space: nowrap; }
  .hm-view button { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px; border: 1px solid var(--hairline-strong); border-radius: 14px; background: var(--surface-card); color: var(--body); font-size: 13px; white-space: nowrap; cursor: pointer; }
  .hm-view button:hover { color: var(--ink); border-color: var(--ink); }
  .hm-view .on, .hm-view .on:hover { background: var(--who, var(--ink)); border-color: var(--who, var(--ink)); color: #fff; font-weight: 600; }
  .hm-view .on:not([style]), .hm-view .on:not([style]):hover { color: var(--surface-card); }
  .hm-view .on .dot { display: none; }
  @media (min-width: 1200px) {
    .shell.is-sub .hm-view { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  }

  /* One member's details: the upstream panel, in two halves (.is-info / .is-calc) */
  .hm-detail-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .hm-detail-bar b { font-size: 15.5px; font-weight: 650; }
  .hm-detail-bar .seg-group { margin-left: 6px; }
  .hm-detail-bar .hm-close { margin-left: auto; height: 30px; font-size: 13px; }
  .hm-detail { zoom: 1.08; cursor: default; margin-top: 9px; }
  .hm-detail:empty { display: none; }
  .hm-detail .audit-sect { margin-top: 0; }
  .hm-detail .audit-sect > summary { display: none; }
  .hm-detail-box.is-info .audit-sect, .hm-detail-box.is-calc .detail-grid { display: none; }
  .hm-detail .d7-chart { min-height: 112px; }
  .shell.is-sub .hm-member { padding: 0 14px 14px; overflow: hidden; border: 2px solid var(--who); }
  .hm-member .hm-detail-bar { margin: 0 -14px; padding: 9px 14px; background: color-mix(in srgb, var(--who) 18%, var(--surface-card)); }
  .hm-member .hm-detail-bar > b { font-size: 18px; }
  .hm-member .hm-detail-bar > span { color: var(--body); font-size: 13px; }
  .hm-member[hidden] { display: none; }
  .hm-member .detail-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); }
  .hm-member .detail-col:nth-child(3) { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); align-items: start; gap: 7px 12px; }
  .hm-member .detail-col:nth-child(3) .detail-col-head { grid-column: 1 / -1; }
  .hm-member .detail-dev-dock { margin: 0; padding: 0; border: 0; }
  .hm-person .hm-detail-box { padding: 2px 18px 14px; }
  .hm-person .hm-detail-bar .seg-group { margin-left: 0; }
  @media (min-width: 621px) {
    .hm-person .detail-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); }
    .hm-person .detail-col:nth-child(3) { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); align-items: start; gap: 7px 12px; }
    .hm-person .detail-col:nth-child(3) .detail-col-head { grid-column: 1 / -1; }
    .hm-person .detail-dev-dock { margin: 0; padding: 0; border: 0; }
  }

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
  .hm-fold > summary { padding: 9px 16px; }

  /* When it was used, and on what */
  .hm-stats { display: grid; grid-template-columns: 1.25fr 1fr 1.2fr 1fr; background: var(--surface-card); border: 1px solid var(--hairline); border-radius: 12px; }
  .hm-stats > div { padding: 7px 14px 8px; min-width: 0; }
  .hm-stats > div + div { border-left: 1px solid var(--hairline); }
  .hm-stats span { display: block; color: var(--muted); font-size: 12px; white-space: nowrap; }
  .hm-stats b { display: block; font-size: 17px; line-height: 1.35; font-weight: 650; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
  .hm-stats small { margin-left: 6px; color: var(--muted); font-size: 12px; font-weight: 400; letter-spacing: 0; }
  .shell.is-sub .hm-right .panel-card { border-radius: 12px; }
  .shell.is-sub .hm-all .panel-head { padding: 6px 14px; min-height: 0; }
  .shell.is-sub .hm-all .panel-body { padding: 9px 14px 10px; }
  .shell.is-sub .hm-all .svg-wrap { min-height: 0; }
  .shell.is-sub .hm-all .svg-chart { max-height: 138px; }
  .shell.is-sub .hm-all .model-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 7px 22px; }
  .shell.is-sub .hm-all .tok-strip { margin-top: 9px; }
  .shell .hm-parts { display: none; justify-self: start; }
  .hm-days { display: flex; gap: 10px; height: 122px; }
  .hm-day { flex: 1 1 0; min-width: 0; max-width: 110px; display: flex; flex-direction: column; justify-content: flex-end; align-items: stretch; text-align: center; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .hm-day-num { color: var(--ink); margin-bottom: 3px; }
  .hm-day-bar { display: flex; flex-direction: column; border-radius: 4px; overflow: hidden; max-height: calc(100% - 40px); }
  .hm-day-bar span { min-height: 1px; }
  .hm-day-lbl { margin-top: 4px; }
  .hm-day.is-ahead { opacity: 0.55; }
  .hm-day.is-ahead .hm-day-bar { height: 2px !important; background: var(--surface-strong); }
  .hm-day.is-today .hm-day-lbl { color: var(--ink); font-weight: 600; }
  .hm-legend { display: flex; flex-wrap: wrap; gap: 2px 14px; margin-top: 7px; font-size: 12.5px; color: var(--body); }
  .hm-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .hm-rules { font-size: 13.5px; }
  .hm-rules dt { font-weight: 600; margin-top: 8px; }
  .hm-rules dt:first-child { margin-top: 0; }
  .hm-rules dd { color: var(--body); line-height: 1.6; }

  .shell.is-fetching #homePeople, .shell.is-fetching #homeStats { opacity: 0.56; }
  #homePeople, #homeStats { transition: opacity 0.16s ease; }

  /* Where they would make the page long, the charts take turns: all three on small screens, the two charts of time beside
     the list in a short window. */
  @media (max-width: 1199px), (max-height: 880px) {
    .shell.is-sub .hm-parts { display: inline-flex; }
    .shell.is-sub .hm-right[data-part="days"] .hm-all > [data-part="hours"],
    .shell.is-sub .hm-right:not([data-part="days"]) .hm-all > [data-part="days"] { display: none; }
  }
  @media (max-width: 1199px) {
    .shell.is-sub .hm-right[data-part="models"] .hm-all > [data-part="hours"],
    .shell.is-sub .hm-right:not([data-part="models"]) .hm-all > [data-part="models"] { display: none; }
  }
  @media (min-width: 1200px) {
    .hm-parts [data-hm-part="models"] { display: none; }
  }
  @media (min-width: 1200px) and (max-width: 1640px) {
    .hm-view { gap: 5px; }
    .hm-view button { height: 26px; padding: 0 9px; font-size: 12.5px; }
    .hm-view .dot { display: none; }
  }
  @media (min-width: 1200px) and (max-height: 880px) {
    .hm-member .hm-detail { zoom: 1; }
    .hm-member .hm-detail .d7-chart { min-height: 96px; }
    .hm-days { height: 100px; }
    .shell.is-sub .hm-all #tokenMixBar { display: none; }
    .shell.is-sub .hm-all .svg-chart { max-height: 130px; }
  }
  @media (max-width: 820px) {
    .hm-members .range-popover { left: 0; right: auto; }
  }
  @media (max-width: 620px) {
    .topbar { padding: 6px 12px; flex-wrap: nowrap; min-height: 46px; }
    .topbar .header-actions { flex-wrap: nowrap; width: auto; }
    .top-fresh .top-fresh-txt { display: none; }
    .brand-title { overflow-wrap: anywhere; }
    main.shell { padding: 10px 10px 14px; gap: 10px; }
    .hm-layout, .hm-left, .hm-all { gap: 10px; }
    .hm-card { padding: 9px 12px 11px; }
    .hm-cars { gap: 18px; }
    .hm-car-left { margin-left: auto; font-size: 12px; }
    .hm-car-left i { display: none; }
    .hm-car-left strong { font-size: 17px; }
    .hm-car-sub { width: 100%; margin: 0; font-size: 12px; }
    .hm-five:not(.is-warn) { display: none; }
    .hm-members-head { padding: 8px 12px; }
    #rulesLine { display: none; }
    .hm-members-head .header-controls { width: auto; flex: 1 1 100%; flex-wrap: nowrap; }
    .hm-ask { flex-wrap: nowrap; overflow-x: auto; padding: 7px 12px; }
    .hm-ask button { min-height: 34px; }
    .hm-ask .hm-note { display: none; }
    .hm-mine { margin: 0 12px 10px; }
    .hm-mine > .hm-fold { flex: 1 1 100%; border-left: 0; border-top: 1px solid var(--hairline); }
    .hm-person .hm-detail-box { padding: 0 8px 12px; }
    .hm-person .detail-win-list { flex-direction: row; }
    .hm-person .detail-win-list > * { flex: 1 1 0; }
    .hm-detail { zoom: 1.04; }
    .hm-stats { grid-template-columns: 1fr 1fr; }
    .hm-stats > div { padding: 5px 12px 6px; }
    .hm-stats > div:nth-child(3) { border-left: 0; }
    .hm-stats > div:nth-child(n+3) { border-top: 1px solid var(--hairline); }
    .hm-days { gap: 6px; }
    .hm-day { font-size: 11px; }
    .shell .hm-parts { justify-self: stretch; height: 36px; }
    .hm-parts button { flex: 1; }
  }
  @media (prefers-reduced-motion: reduce) { .hm-chev, #homePeople, #homeStats { transition: none; } }
`;
