// Cursor DESIGN.md-inspired single-screen console & 2-pane settings workspace for agy-family.
// Tokens from https://getdesign.md/cursor/design-md:
// - Warm cream canvas (#f7f7f4), pure white hairline cards (#ffffff, 1px #e6e5e0, 0 drop shadow), IDE sub-panes (#fafaf7)
// - Warm near-black ink (#26251e) with weight-400 editorial display numbers + JetBrains Mono on all numeric/code surfaces
// - Single brand voltage: Cursor Orange (#f54e00, active #d04200) reserved strictly for primary CTAs & brand mark
// - Signature AI-timeline pastel palette (#dfa88f, #9fc9a2, #9fbbe0, #c0a8dd, #c08532) scoped to telemetry visualizations
// - The page scrolls: it was once pinned to one screen, which hid whatever came after it.

import { renderBodyMarkup } from './ui/markup.mjs';
import { SCRIPT_ADMIN } from './ui/script-admin.mjs';
import { SCRIPT_BOARD } from './ui/script-board.mjs';
import { SCRIPT_HOME } from './ui/script-home.mjs';
import { STYLES_HOME } from './ui/styles-home.mjs';
import { SCRIPT_CONTROLS } from './ui/script-controls.mjs';
import { SCRIPT_DEVICES } from './ui/script-devices.mjs';
import { SCRIPT_QUOTA_AUDIT } from './ui/script-quota-audit.mjs';
import { SCRIPT_EVIDENCE } from './ui/script-evidence.mjs';
import { SCRIPT_NOTICES } from './ui/script-notices.mjs';
import { renderScriptCore } from './ui/script-core.mjs';
import { STYLES_BASE } from './ui/styles-base.mjs';
import { STYLES_DEVICES } from './ui/styles-devices.mjs';
import { STYLES_MODALS } from './ui/styles-modals.mjs';
import { STYLES_NOTICES } from './ui/styles-notices.mjs';

export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">' +
  '<rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.5" fill="#26251e" stroke="#454339" stroke-width="1.5"/>' +
  '<path d="M9.2 22.8L16 8.2L22.8 22.8" stroke="#f7f7f4" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<circle cx="16" cy="20.4" r="2.7" fill="#f54e00"/>' +
  '</svg>';

const FAVICON_DATA_URI = 'data:image/svg+xml,' + encodeURIComponent(FAVICON_SVG);

export function renderDashboardHtml({ boardTitle = 'Antigravity 家庭组' } = {}) {
  const safeTitle = String(boardTitle)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}" />
<link rel="shortcut icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="apple-touch-icon" href="/favicon.svg" />
<meta name="theme-color" content="#f7f7f4" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#171612" media="(prefers-color-scheme: dark)" />
<style>
${STYLES_BASE}
${STYLES_MODALS}
${STYLES_NOTICES}
${STYLES_DEVICES}
${STYLES_HOME}
</style>
</head>
${renderBodyMarkup({ safeTitle, faviconSvg: FAVICON_SVG })}
<script>
${renderScriptCore()}
${SCRIPT_BOARD}
${SCRIPT_HOME}
${SCRIPT_ADMIN}
${SCRIPT_NOTICES}
${SCRIPT_DEVICES}
${SCRIPT_QUOTA_AUDIT}
${SCRIPT_EVIDENCE}
${SCRIPT_CONTROLS}
</script>
</body>
</html>`;
}
