// UI/UX audit (2026-11-30): what the Site Audit cannot see. The crawler scores technical SEO;
// this module scores whether a human on a phone can read the page, tap the button and trust the
// business fast enough to call. Pure functions over fetched HTML + the page's own CSS text —
// no DB, no network, no layout engine. That last part is a stated limit: checks read what the
// source DECLARES (viewport, font sizes, declared tap-target heights, declared color pairs,
// missing width/height attributes). Rendered-pixel claims are never made; every issue carries
// the measured declaration as its evidence.
//
// Output shape matches the optimizer family: each issue is
// { type, source: 'uiux', category, severity, page, title, evidence, why, deduction, fix }
// where fix is a concrete CSS/HTML snippet draft — never applied anywhere from here.
import * as cheerio from 'cheerio';

export const UIUX_CATEGORIES = {
  mobile: { label: 'Mobile layout', max: 25 },
  hierarchy: { label: 'Visual hierarchy', max: 15 },
  conversion: { label: 'Conversion elements', max: 25 },
  accessibility: { label: 'Accessibility basics', max: 20 },
  stability: { label: 'Stability & speed signals', max: 10 },
  hygiene: { label: 'HTML/CSS hygiene', max: 5 },
};

const MIN_TAP_PX = 44; // WCAG 2.5.8 / Apple HIG floor for a comfortable tap target
const MIN_BODY_FONT_PX = 16; // below this, iOS Safari auto-zooms focused form fields

// ---------- tiny CSS reader (declarations only; no cascade beyond source order) ----------
export function parseCssRules(cssText) {
  const rules = [];
  const clean = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const selector = m[1].replace(/\s+/g, ' ').trim();
    if (!selector || selector.startsWith('@')) continue;
    const decls = {};
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i < 1) continue;
      decls[d.slice(0, i).trim().toLowerCase()] = d.slice(i + 1).trim().toLowerCase();
    }
    rules.push({ selector, decls });
  }
  return rules;
}

const px = (v) => {
  const m = String(v || '').match(/^(-?\d+(?:\.\d+)?)px\b/);
  return m ? Number(m[1]) : null;
};
// font-size in px, rem or em (root = 16px). Returns null when not resolvable from the declaration.
const fontPx = (v) => {
  const s = String(v || '').trim();
  const m = s.match(/^(\d+(?:\.\d+)?)(px|rem|em)\b/);
  if (!m) return null;
  return m[2] === 'px' ? Number(m[1]) : Number(m[1]) * 16;
};

const NAMED = { white: [255, 255, 255], black: [0, 0, 0], red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255], gray: [128, 128, 128], grey: [128, 128, 128], yellow: [255, 255, 0], navy: [0, 0, 128], orange: [255, 165, 0] };
export function parseColor(v) {
  const s = String(v || '').trim().toLowerCase();
  const hex = s.match(/#([0-9a-f]{3,8})\b/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length >= 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return NAMED[s] || null;
}
const luminance = ([r, g, b]) => [r, g, b].map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
export function contrastRatio(fg, bg) {
  const a = parseColor(fg); const b = parseColor(bg);
  if (!a || !b) return null;
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

// The "fold zone": the header plus the hero (first section-like block in the body). CTA and
// trust checks search this zone — it is what a visitor sees before scrolling on most phones.
function foldZone($) {
  const parts = [];
  const header = $('header').first();
  if (header.length) parts.push(header);
  const scope = $('main').length ? $('main') : $('body');
  const hero = scope.children('section, div').filter((_, el) => /hero|banner|masthead|jumbotron|intro|splash/i.test(`${$(el).attr('class') || ''} ${$(el).attr('id') || ''}`)).first();
  if (hero.length) parts.push(hero);
  else {
    const first = scope.children('section, div').first();
    if (first.length && first.parents('header').length === 0) parts.push(first);
  }
  return parts;
}

const CTA_WORDS = /free\s+(estimate|inspection|quote|consultation)|get\s+(a\s+)?(quote|estimate)|request\s+(a\s+)?(quote|estimate|callback)|schedule|book\s+(now|online|a\b)|call\s+now|contact\s+us|get\s+started/i;
const TRUST_WORDS = /(\d[\d,]*\+?\s*(reviews|ratings)|\b\d(\.\d)?\s*(stars?|★)|licensed|insured|bonded|bbb|better business|guarantee|warranty|since\s+\d{4}|\d+\s*years?\s+(of\s+)?(experience|in business))/i;

export function analyzeUiuxPage({ url, html, cssTexts = [] } = {}) {
  const issues = [];
  const push = (category, type, severity, deduction, title, evidence, why, snippet, note) => {
    issues.push({ type, source: 'uiux', category, severity, page: url, title, evidence, why, deduction, fix: { kind: 'css-html-snippet', snippet: snippet || '', note: note || 'Draft snippet — apply it in the site theme/template by hand; nothing is changed from here.' } });
  };
  if (!html) {
    push('stability', 'page-unreachable', 'critical', 10, 'Page could not be fetched for the UI/UX check', `No HTML returned for ${url}`, 'A page the checker cannot load is a page some visitors and crawlers cannot load either.', '', 'Check the URL responds 200 with HTML, then re-run.');
    return { url, issues, signals: {} };
  }
  const $ = cheerio.load(html);
  const styleText = $('style').map((_, el) => $(el).text()).get().join('\n');
  const rules = parseCssRules([styleText, ...(cssTexts || [])].join('\n'));
  const fold = foldZone($);
  const foldText = fold.map((p) => $(p).text().replace(/\s+/g, ' ')).join(' ');
  const inFold = (sel) => fold.some((p) => $(p).find(sel).length > 0 || $(p).is(sel));
  const signals = {};

  // ---------- mobile ----------
  const viewport = $('meta[name="viewport"]').attr('content') || '';
  signals.viewport = viewport || null;
  if (!viewport) {
    push('mobile', 'viewport-missing', 'critical', 15, 'No viewport meta tag — the page renders desktop-width on phones', 'No <meta name="viewport"> found', 'Without a viewport the phone shows a shrunken desktop page: text needs pinch-zoom and tap targets shrink below finger size. Most local-service traffic is mobile.', '<meta name="viewport" content="width=device-width, initial-scale=1">');
  } else {
    if (/user-scalable\s*=\s*no/i.test(viewport) || /maximum-scale\s*=\s*1(\.0)?\b/i.test(viewport)) {
      push('mobile', 'viewport-zoom-disabled', 'warning', 8, 'Viewport disables pinch zoom', `content="${viewport}"`, 'Blocking zoom locks out low-vision visitors and fails WCAG 1.4.4; it also signals an outdated mobile template.', '<meta name="viewport" content="width=device-width, initial-scale=1">', 'Remove maximum-scale and user-scalable=no; let the layout, not the browser lock, do the work.');
    }
    if (!/width\s*=\s*device-width/i.test(viewport)) {
      push('mobile', 'viewport-not-responsive', 'warning', 6, 'Viewport does not use device width', `content="${viewport}"`, 'A fixed-width viewport forces horizontal scrolling or shrink-to-fit on most phones.', '<meta name="viewport" content="width=device-width, initial-scale=1">');
    }
  }
  for (const r of rules) {
    if (/^(html|body)$/.test(r.selector.replace(/\s/g, '')) || r.selector === 'body') {
      const fs = fontPx(r.decls['font-size']);
      if (fs != null && fs < MIN_BODY_FONT_PX) {
        push('mobile', 'base-font-too-small', 'warning', 5, `Base font size is ${fs}px — below the ${MIN_BODY_FONT_PX}px readability floor`, `CSS rule "${r.selector}" declares font-size: ${r.decls['font-size']}`, 'Small base text strains reading on phones and makes every relative size on the page smaller with it.', 'body { font-size: 16px; line-height: 1.55; }');
        break;
      }
    }
  }
  const fieldRule = rules.find((r) => /(^|[,\s])(input|textarea|select)([\s:.,[]|$)/.test(r.selector) && fontPx(r.decls['font-size']) != null && fontPx(r.decls['font-size']) < MIN_BODY_FONT_PX);
  if (fieldRule) {
    push('mobile', 'input-font-too-small', 'warning', 4, `Form fields render at ${fontPx(fieldRule.decls['font-size'])}px — iOS zooms the page on every field tap`, `CSS rule "${fieldRule.selector}" declares font-size: ${fieldRule.decls['font-size']}`, 'Safari auto-zooms when a focused field is under 16px; the jump loses the visitor\'s place mid-form and measurably raises abandonment.', 'input, textarea, select { font-size: 16px; }');
  }
  // Tap targets: only declared sizes are evidence (no layout engine — see module header).
  let tapCount = 0;
  for (const r of rules) {
    if (!/(^|[,\s>+~])(a|button)([\s:.,[]|$)/.test(r.selector) && !/btn|button|cta/i.test(r.selector)) continue;
    const h = px(r.decls['min-height']) ?? px(r.decls.height);
    if (h != null && h < MIN_TAP_PX && tapCount < 4) {
      tapCount++;
      push('mobile', 'tap-target-too-small', 'warning', 2, `Tap target declared at ${h}px tall — under the ${MIN_TAP_PX}px minimum`, `CSS rule "${r.selector}" declares ${r.decls['min-height'] ? 'min-height' : 'height'}: ${h}px`, 'Undersized buttons and links are the top mobile mis-tap cause; a missed tap on the call/quote button is a lost lead.', `${r.selector.split(',')[0].trim()} { min-height: 48px; display: inline-flex; align-items: center; }`);
    }
  }
  $('a[href], button').each((_, el) => {
    const style = $(el).attr('style') || '';
    const h = px((style.match(/height\s*:\s*([^;]+)/i) || [])[1]);
    if (h != null && h < MIN_TAP_PX && tapCount < 4) {
      tapCount++;
      push('mobile', 'tap-target-too-small', 'warning', 2, `Inline-sized tap target is ${h}px tall`, `<${el.tagName.toLowerCase()} href="${$(el).attr('href') || ''}"> carries style="height: ${h}px"`, 'Undersized buttons and links are the top mobile mis-tap cause.', 'Give the element min-height: 48px (and padding so the visible box matches the tap box).');
    }
  });
  signals.tapTargetsFlagged = tapCount;

  // ---------- hierarchy ----------
  const h1s = $('h1').map((_, el) => $(el).text().replace(/\s+/g, ' ').trim()).get();
  signals.h1Count = h1s.length;
  if (h1s.length === 0) push('hierarchy', 'h1-missing', 'critical', 8, 'No H1 on the page', '0 <h1> elements found', 'The H1 is the page\'s one-sentence promise; without it the visitor (and the crawler) has to guess what the page offers.', '<h1>Roof Repair in Richmond, KY — Fixed Right, Guaranteed</h1>', 'One H1, written as the offer, above the first CTA.');
  if (h1s.length > 1) push('hierarchy', 'h1-multiple', 'warning', 5, `${h1s.length} H1 elements compete on one page`, `H1s: ${h1s.slice(0, 3).map((t) => `"${t.slice(0, 60)}"`).join(', ')}`, 'Multiple H1s blur the page\'s single message and usually mean the template promotes section titles by mistake.', 'Keep one <h1> (the offer); demote the rest to <h2>.');
  let lastLevel = 0; let skips = 0;
  $('h1, h2, h3, h4, h5, h6').each((_, el) => {
    const lvl = Number(el.tagName.slice(1));
    if (lastLevel && lvl > lastLevel + 1) skips++;
    lastLevel = lvl;
  });
  if (skips) push('hierarchy', 'heading-order-skips', 'notice', Math.min(6, skips * 2), `Heading levels skip ${skips} time(s) (e.g. H1 straight to H3)`, `${skips} skipped level(s) in the heading outline`, 'Skipped levels break the outline screen readers navigate by and usually mark sections styled by tag instead of by class.', 'Renumber the outline H1 → H2 → H3 in order; style with classes, not heading tags.');
  const foldCtas = fold.flatMap((p) => $(p).find('a[href], button').get().map((el) => ({ text: $(el).text().replace(/\s+/g, ' ').trim(), href: $(el).attr('href') || '' })));
  const foldCta = foldCtas.find((c) => CTA_WORDS.test(c.text) || /^tel:/i.test(c.href));
  signals.foldCta = foldCta ? foldCta.text || foldCta.href : null;
  if (!foldCta) {
    push('hierarchy', 'no-cta-above-fold', 'critical', 7, 'No call-to-action above the fold', 'The header + hero contain no estimate/quote/call CTA (checked link and button text and tel: links)', 'The first screen is the only one every visitor sees. With no action on it, the page relies on the visitor hunting for how to buy.', '<a class="btn btn-primary" href="/contact">Get a Free Estimate</a>', 'Put one primary CTA in the hero, next to the H1 — same words as the offer.');
  }

  // ---------- conversion ----------
  const telLinks = $('a[href^="tel:"]').length;
  signals.telLinks = telLinks;
  if (telLinks === 0) {
    push('conversion', 'no-click-to-call', 'critical', 8, 'No click-to-call link anywhere on the page', '0 <a href="tel:…"> elements', 'For a local service business the phone call IS the conversion. On mobile, an unlinked number forces copy-paste — most visitors won\'t.', '<a href="tel:+15550100100">(555) 010-0100</a>', 'Link every phone number instance; the header number matters most.');
  } else if (!inFold('a[href^="tel:"]')) {
    push('conversion', 'call-not-in-header', 'warning', 4, 'Phone number is not linked in the header/hero', `${telLinks} tel: link(s) exist, none in the header or hero`, 'Callers in a hurry look top-right first; a number buried in the footer costs calls.', '<a class="header-call" href="tel:+15550100100">Call (555) 010-0100</a>');
  }
  const quoteCta = $('a[href], button').filter((_, el) => CTA_WORDS.test($(el).text())).length;
  signals.quoteCtas = quoteCta;
  if (quoteCta === 0) push('conversion', 'no-quote-cta', 'critical', 8, 'No estimate/quote call-to-action on the page', 'No link or button text matches estimate / quote / schedule / book / contact patterns', 'Visitors who are ready to buy need the exact next step named. "Learn more" is not it.', '<a class="btn" href="/free-estimate">Get My Free Estimate</a>');
  $('form').each((fi, form) => {
    const fields = $(form).find('input:not([type="hidden"]):not([type="submit"]), textarea, select').length;
    if (fields > 7) push('conversion', 'form-too-long', 'warning', 5, `Form #${fi + 1} asks for ${fields} fields`, `${fields} visible fields (name/phone/email/address/message is 5)`, 'Every field past the essentials cuts completion; long forms on service pages routinely lose a third or more of starts.', 'Keep the quote form to name, phone, service, message. Collect the rest on the call.', '');
    const unlabeled = $(form).find('input:not([type="hidden"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"]), textarea, select').filter((_, el) => {
      const id = $(el).attr('id');
      return !$(el).attr('aria-label') && !(id && $(`label[for="${id}"]`).length) && !$(el).closest('label').length;
    }).length;
    if (unlabeled) push('accessibility', 'input-no-label', 'warning', Math.min(6, unlabeled * 2), `${unlabeled} form field(s) have no label`, 'Fields rely on placeholder text alone (no <label>, aria-label or wrapping label)', 'Placeholders vanish while typing; unlabeled fields fail WCAG 1.3.1/3.3.2 and confuse autofill.', '<label for="phone">Phone</label>\n<input id="phone" name="phone" type="tel" autocomplete="tel">');
  });
  signals.trustAboveFold = TRUST_WORDS.test(foldText);
  if (!signals.trustAboveFold) {
    push('conversion', 'no-trust-above-fold', 'warning', 6, 'No trust signal above the fold (reviews, licensed/insured, guarantee, years)', 'Header + hero text matches none of: review counts, star ratings, licensed/insured/bonded, BBB, guarantee/warranty, "since YYYY", years of experience', 'A homeowner letting a stranger onto their roof checks credibility before price. The proof has to sit next to the ask, not three scrolls down.', '<p class="trust-bar">★ 5.0 from 24 reviews · Licensed &amp; insured · Workmanship guarantee</p>', 'Use only claims that are true and current; pull the live review count, never hard-code a stale one.');
  }

  // ---------- accessibility ----------
  const imgs = $('img');
  const noAlt = imgs.filter((_, el) => $(el).attr('alt') == null).length;
  if (noAlt) push('accessibility', 'img-missing-alt', 'warning', Math.min(6, noAlt), `${noAlt} image(s) have no alt attribute at all`, `${noAlt} of ${imgs.length} <img> elements lack alt (empty alt="" is fine for decoration; a missing attribute is not)`, 'Screen readers announce the file name instead; image search also reads alt text.', '<img src="crew-repair.jpg" alt="Crew repairing a storm-damaged shingle roof in Richmond, KY" width="1200" height="800">');
  const noDims = imgs.filter((_, el) => !$(el).attr('width') || !$(el).attr('height')).length;
  signals.images = imgs.length; signals.imagesNoDims = noDims;
  if (noDims) push('stability', 'img-no-dimensions', 'warning', Math.min(5, Math.ceil(noDims / 2)), `${noDims} image(s) declare no width/height — the layout will jump as they load`, `${noDims} of ${imgs.length} <img> elements miss width or height`, 'Without dimensions the browser cannot reserve the box: text shifts while reading (CLS), and the tap target under a thumb moves.', '<img src="…" width="1200" height="800" alt="…">', 'Use the image\'s real pixel dimensions; CSS keeps it responsive with height:auto.');
  let iconLinks = 0;
  $('a[href]').each((_, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!text && !$(el).attr('aria-label') && !$(el).attr('title') && $(el).find('img[alt]').length === 0) iconLinks++;
  });
  if (iconLinks) push('accessibility', 'icon-link-no-label', 'notice', Math.min(4, iconLinks * 2), `${iconLinks} link(s) have no text, label or alt — invisible to screen readers`, 'Anchors whose only content is an unlabeled icon/image', 'An unnamed link is announced as the raw URL; keyboard and voice users cannot tell where it goes.', '<a href="…" aria-label="See our reviews on Google">…</a>');
  let contrastFails = 0;
  for (const r of rules) {
    if (!r.decls.color || !(r.decls['background-color'] || r.decls.background)) continue;
    const ratio = contrastRatio(r.decls.color, r.decls['background-color'] || r.decls.background);
    if (ratio != null && ratio < 4.5 && contrastFails < 3) {
      contrastFails++;
      push('accessibility', 'contrast-too-low', 'warning', 4, `Declared text/background contrast is ${ratio}:1 — under the 4.5:1 WCAG AA floor`, `CSS rule "${r.selector}" sets color: ${r.decls.color} on ${r.decls['background-color'] || r.decls.background}`, 'Low-contrast text is unreadable in sunlight on a phone — exactly where a homeowner with a leak is standing.', `${r.selector.split(',')[0].trim()} { /* raise text toward the background's opposite pole until the pair reaches 4.5:1 */ }`, 'Check the pair at any contrast checker; small text needs 4.5:1, large headings 3:1.');
    }
  }
  signals.contrastFails = contrastFails;
  if (!$('html').attr('lang')) push('accessibility', 'html-lang-missing', 'notice', 3, 'The <html> tag declares no language', 'No lang attribute on <html>', 'Screen readers pick pronunciation rules from lang; search engines use it as a locale hint.', '<html lang="en">');
  const outlineKilled = rules.some((r) => /outline\s*:/.test(Object.entries(r.decls).map(([k, v]) => `${k}:${v}`).join(';')) && (r.decls.outline === 'none' || r.decls.outline === '0') && !r.selector.includes(':focus'));
  if (outlineKilled) push('accessibility', 'focus-outline-removed', 'warning', 4, 'CSS removes focus outlines without a visible replacement', 'A rule sets outline: none/0 outside a :focus selector', 'Keyboard users lose their place on the page entirely; this is one of the most common WCAG 2.4.7 failures.', ':focus-visible { outline: 3px solid #f0a840; outline-offset: 2px; }');

  // ---------- stability & speed signals ----------
  const headScripts = $('head script[src]').filter((_, el) => !$(el).attr('async') && !$(el).attr('defer') && ($(el).attr('type') || '') !== 'module').length;
  if (headScripts) push('stability', 'render-blocking-scripts', 'warning', Math.min(4, headScripts * 2), `${headScripts} script(s) in <head> block first paint (no async/defer)`, `${headScripts} synchronous <script src> in the head`, 'Every blocking script delays the moment the visitor sees the headline and the call button — on a mid-range phone this is the LCP budget.', '<script src="…" defer></script>', 'Defer what can wait; async only for fully independent scripts (analytics).');
  const headCss = $('head link[rel="stylesheet"]').length;
  if (headCss > 4) push('stability', 'many-stylesheets', 'notice', 2, `${headCss} stylesheets load in the head`, `${headCss} <link rel="stylesheet"> in <head>`, 'Each stylesheet is a render-blocking request; a stack of plugin CSS files is the usual WordPress cause.', 'Concatenate/inline critical CSS and defer the rest (the theme or a performance plugin can do this).');

  // ---------- hygiene ----------
  const ids = {};
  $('[id]').each((_, el) => { const id = $(el).attr('id'); if (id) ids[id] = (ids[id] || 0) + 1; });
  const dupIds = Object.entries(ids).filter(([, n]) => n > 1);
  if (dupIds.length) push('hygiene', 'duplicate-ids', 'warning', 2, `Duplicate id attribute(s): ${dupIds.slice(0, 3).map(([id]) => `"${id}" ×${ids[id]}`).join(', ')}`, `${dupIds.length} id value(s) used more than once`, 'Duplicate ids break anchor links, labels and any JS that selects by id — and mark the HTML invalid.', 'Give each element a unique id; select repeats by class instead.');
  const landmarks = { header: $('header').length > 0, nav: $('nav').length > 0, main: $('main').length > 0, footer: $('footer').length > 0 };
  signals.landmarks = landmarks;
  const missingLandmarks = Object.entries(landmarks).filter(([, ok]) => !ok).map(([k]) => k);
  if (missingLandmarks.length) push('hygiene', 'landmarks-missing', 'notice', 2, `Missing landmark element(s): ${missingLandmarks.join(', ')}`, `Present: ${Object.entries(landmarks).filter(([, ok]) => ok).map(([k]) => k).join(', ') || 'none'}`, 'Landmarks are how assistive tech (and crawlers) map the page; div-soup forces everyone to guess the structure.', '<header>…</header><nav aria-label="Main">…</nav><main>…</main><footer>…</footer>');
  const inlineStyles = $('[style]').length;
  signals.inlineStyles = inlineStyles;
  if (inlineStyles > 30) push('hygiene', 'inline-style-sprawl', 'notice', 2, `${inlineStyles} elements carry inline style attributes`, `${inlineStyles} style="…" attributes (sprawl threshold 30)`, 'Inline styles cannot be cached, reused or overridden cleanly — every redesign becomes hand-editing every page.', 'Move repeated inline styles into named classes in the theme stylesheet.');

  return { url, issues, signals };
}

// Site summary: homepage counts double (it is the template most pages inherit and the top
// landing page). Category scores are each category's max minus its deductions, floored at 0,
// expressed as a percentage.
export function summarizeUiux(pages) {
  const all = [];
  for (const p of pages || []) {
    const weight = p.weight || 1;
    for (const i of p.issues) all.push({ ...i, weight });
  }
  const byCategory = {};
  for (const [key, cat] of Object.entries(UIUX_CATEGORIES)) {
    const ded = all.filter((i) => i.category === key).reduce((a, i) => a + i.deduction * (i.weight || 1), 0) / Math.max(1, (pages || []).reduce((a, p) => a + (p.weight || 1), 0));
    byCategory[key] = { label: cat.label, max: cat.max, deduction: Math.round(ded * 10) / 10, score: Math.max(0, Math.round((1 - Math.min(cat.max, ded) / cat.max) * 100)) };
  }
  const totalDed = Object.values(byCategory).reduce((a, c) => a + Math.min(c.max, c.deduction), 0);
  const totalMax = Object.values(UIUX_CATEGORIES).reduce((a, c) => a + c.max, 0);
  const score = Math.max(0, Math.round((1 - totalDed / totalMax) * 100));
  const issues = all.sort((a, b) => b.deduction - a.deduction);
  return { score, byCategory, issues, pagesChecked: (pages || []).length, critical: issues.filter((i) => i.severity === 'critical').length };
}
