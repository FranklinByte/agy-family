// Notice text → safe HTML. Runs in the browser (its source is inlined into the page script) and in tests, so it
// must stay self-contained: no imports, no references to anything outside its own body.
//
// A small, safe formatting subset (family branch), so a notice can be skimmed:
//   ## 小标题 (#, ##, ###)   【小标题】 alone on a line   **加粗**   `代码`
//   - / * / · / • 列表项      1. / 1) / 1、 编号项          > 引用      --- 分隔线
//   blank line = new paragraph; a single line break stays a line break; web addresses become links.
// Every piece of text is HTML-escaped first and only these fixed tags are added, so a notice cannot inject markup.

export function noticeBodyHtml(text) {
  const escapeHtml = (s) =>
    String(s ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  // ASCII address characters only, so Chinese text written right after a link is not swallowed into it.
  const urlRe = /https?:\/\/[A-Za-z0-9\-._~:\/?#[\]@!$&()*+,;=%]+/g;
  // Escaped text with `code`, **bold** and 【label】 marked up (code spans are left alone inside).
  const fmt = (s) =>
    escapeHtml(s)
      .split(/(`[^`]+`)/)
      .map((part, i) =>
        i % 2
          ? '<code>' + part.slice(1, -1) + '</code>'
          : part.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>').replace(/【([^】]{1,30})】/g, '<strong>【$1】</strong>'),
      )
      .join('');
  const inline = (raw) => {
    let out = '';
    let last = 0;
    for (const match of raw.matchAll(urlRe)) {
      // Punctuation at the end of a URL almost always belongs to the sentence around it.
      const url = match[0].replace(/[.,;:!?)\]]+$/, '');
      if (url.length < 10) continue;
      out += fmt(raw.slice(last, match.index));
      out += '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(url) + '</a>';
      last = match.index + url.length;
    }
    return out + fmt(raw.slice(last));
  };

  const html = [];
  let para = [];
  let list = null;
  let quote = [];
  const flushPara = () => {
    if (para.length) html.push('<p>' + para.map(inline).join('<br>') + '</p>');
    para = [];
  };
  const flushList = () => {
    if (list) html.push('<' + list.type + '>' + list.items.map((item) => '<li>' + inline(item) + '</li>').join('') + '</' + list.type + '>');
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) html.push('<blockquote>' + quote.map(inline).join('<br>') + '</blockquote>');
    quote = [];
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };
  const addItem = (type, item) => {
    flushPara();
    flushQuote();
    if (list && list.type !== type) flushList();
    if (!list) list = { type, items: [] };
    list.items.push(item);
  };

  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const t = line.trim();
    let m;
    if (!t) {
      flushAll();
    } else if ((m = /^(#{1,3})\s+(.+)$/.exec(t))) {
      flushAll();
      html.push('<div class="nb-h nb-h' + m[1].length + '">' + inline(m[2]) + '</div>');
    } else if (/^【[^】]{1,30}】$/.test(t)) {
      flushAll();
      html.push('<div class="nb-h nb-h2">' + escapeHtml(t) + '</div>');
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flushAll();
      html.push('<hr>');
    } else if ((m = /^[-*•·]\s+(.+)$/.exec(t))) {
      addItem('ul', m[1]);
    } else if ((m = /^\d{1,2}(?:[.)]\s+|、\s*)(.+)$/.exec(t))) {
      addItem('ol', m[1]);
    } else if ((m = /^>\s?(.*)$/.exec(t))) {
      flushPara();
      flushList();
      quote.push(m[1]);
    } else {
      flushList();
      flushQuote();
      para.push(t);
    }
  }
  flushAll();
  return html.join('');
}
