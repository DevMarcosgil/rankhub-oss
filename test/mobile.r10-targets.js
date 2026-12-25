// Phone tap-target probe for test/mobile.r10-phone.test.js (r10 phone track, 2026-10-05). Not a test file itself.
// TARGETS(min) is a page expression for cdp-phone's evaluate(): every visible control (link, button, form field, summary,
// label wrapping a field) narrower or shorter than `min` CSS px, using WCAG 2.5.8's inline exception: a link that sits in a
// line of other text (a sentence, a "x · y" row) is sized by that text and is not counted. Also reports the main column
// width and whether the page shows a heading on screen.
export const TARGETS = (min = 24) => `(() => {
  const min = ${Number(min)};
  const sel = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab]';
  const out = []; let total = 0; let under44 = 0;
  const inSentence = (el) => {
    if (el.tagName !== 'A' || getComputedStyle(el).display !== 'inline') return false;
    const p = el.parentElement; if (!p) return false;
    const own = (el.textContent || '').trim().length;
    const all = (p.textContent || '').trim().length;
    return all - own >= 3;
  };
  for (const el of document.querySelectorAll(sel)) {
    if (el.checkVisibility && !el.checkVisibility()) continue;
    if (el.closest('.leaflet-control-attribution')) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    // A field wrapped in a label is tapped through the label: measure the bigger of the two.
    const lab = el.matches('input, select, textarea') ? el.closest('label') : null;
    const lr = lab ? lab.getBoundingClientRect() : null;
    const w = Math.max(r.width, lr ? lr.width : 0), h = Math.max(r.height, lr ? lr.height : 0);
    total++; if (h < 44) under44++;
    if ((w < min || h < min) && !inSentence(el)) out.push({ el: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '') + (el.type ? '[' + el.type + ']' : ''), text: (el.textContent || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 24), w: Math.round(w), h: Math.round(h) });
  }
  const main = document.querySelector('main.content') || document.querySelector('main') || document.body;
  const heads = [...document.querySelectorAll('h1, [role=heading][aria-level="1"], .m-title')].filter((h) => h.checkVisibility() && h.getBoundingClientRect().height > 0 && (h.textContent || '').trim());
  return { total, under44, small: out, mainW: Math.round(main.getBoundingClientRect().width), heading: heads.length ? heads[0].textContent.trim().slice(0, 40) : null };
})()`;
