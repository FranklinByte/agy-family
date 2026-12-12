// Notice text → safe HTML. Runs in the browser (its source is inlined into the page script) and in tests, so it
// must stay self-contained: no imports, no references to anything outside its own body.

export function noticeBodyHtml(text) {
  const escapeHtml = (s) =>
    String(s ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  const src = String(text ?? '');
  // ASCII address characters only, so Chinese text written right after a link is not swallowed into it.
  const urlRe = /https?:\/\/[A-Za-z0-9\-._~:\/?#[\]@!$&()*+,;=%]+/g;
  let out = '';
  let last = 0;
  for (const match of src.matchAll(urlRe)) {
    // Punctuation at the end of a URL almost always belongs to the sentence around it.
    const url = match[0].replace(/[.,;:!?)\]]+$/, '');
    if (url.length < 10) continue;
    out += escapeHtml(src.slice(last, match.index));
    out += '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(url) + '</a>';
    last = match.index + url.length;
  }
  return out + escapeHtml(src.slice(last));
}
