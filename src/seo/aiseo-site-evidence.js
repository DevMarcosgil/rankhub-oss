// AISEO-128 / AISEO-130. Pure analysis of supplied evidence, no I/O or HTML rendering.
import * as cheerio from 'cheerio';

export const MAX_ASSET_ROWS = 80;
export const MAX_ANSWER_PHRASES = 15;
export const MAX_RAW_HTML_BYTES = 256 * 1024;

const ASSET_TYPES = {
  data: { label: 'Original data', action: 'Create one dated dataset page. Show the source, sample size, date range and methodology next to the numbers.' },
  tool: { label: 'Useful tool', action: 'Create one calculator or interactive checklist for a recurring customer question. Show its assumptions, inputs and results.' },
  guide: { label: 'Practical guide', action: 'Create one step-by-step guide with first-party examples and a useful downloadable checklist or template.' },
};
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const pathBase = 'https://aiseo-local.invalid';
const wordCount = s => s.trim().split(/\s+/).filter(Boolean).length;

function assetUrl(value) {
  if (typeof value !== 'string' || value.length > 500 || /[\x00-\x20\x7f\\]/.test(value.trim())) return null;
  const s = value.trim();
  const relative = s.startsWith('/') && !s.startsWith('//');
  if (!relative && !/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s, pathBase);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || !u.hostname || (relative && u.pathname.startsWith('//'))) return null;
    // Hashes and tracking query values do not make a new asset. No URL is fetched.
    const route = u.pathname.replace(/\/+$/, '') || '/';
    return { display: relative ? u.pathname : u.origin + u.pathname, key: (relative ? '' : u.origin) + route };
  } catch {
    return null;
  }
}

/**
 * Input: {assets:[{kind:'data'|'tool'|'guide', title, url, evidence}]}.
 * Explicit [] means reviewed and none supplied; undefined means not reviewed.
 * Score is equally weighted category coverage (not link/citation likelihood).
 * One documented URL/path scores once. Evidence is declared, never live-verified.
 */
export function analyzeLinkableAssets({ assets } = {}) {
  const byKind = new Map(Object.keys(ASSET_TYPES).map(kind => [kind, []]));
  const issues = [];
  const reviewed = Array.isArray(assets) && assets.length <= MAX_ASSET_ROWS;
  if (!reviewed) {
    issues.push(assets == null ? 'No asset inventory submitted.' : `Provide an array of at most ${MAX_ASSET_ROWS} asset records.`);
  } else {
    const seen = new Set();
    for (let i = 0; i < assets.length; i++) {
      const row = assets[i];
      const kind = text(row?.kind, 16).toLowerCase();
      const title = text(row?.title, 160);
      const evidence = text(row?.evidence, 360);
      const url = assetUrl(row?.url);
      if (!own(ASSET_TYPES, kind) || !title || !url || !evidence) {
        issues.push(`Row ${i + 1}: provide a category, title, page URL/path and a short note describing the asset.`);
        continue;
      }
      if (seen.has(url.key)) {
        issues.push(`Row ${i + 1}: the page is already counted; list distinct pages for additional assets.`);
        continue;
      }
      seen.add(url.key);
      byKind.get(kind).push({ title, url: url.display, evidence });
    }
  }
  const categories = Object.entries(ASSET_TYPES).map(([kind, { label, action }]) => {
    const supplied = byKind.get(kind);
    const status = !reviewed ? 'unknown' : supplied.length ? 'documented' : 'missing';
    return { kind, label, status, assets: supplied, action: status === 'documented' ? 'Verify the page is easy to find and link to. Recheck its sources when it changes.' : action };
  });
  const covered = categories.filter(r => r.status === 'documented').length;
  return {
    status: !reviewed ? 'insufficient' : issues.length ? 'incomplete' : 'scored',
    score: reviewed ? Math.round(covered / categories.length * 100) : null,
    covered, total: categories.length, categories, issues,
    nextAction: !reviewed ? 'Review the site and enter its existing data, tools and guides with a page URL and evidence note.'
      : categories.find(r => r.status === 'missing')?.action || 'Keep the evidence current and make the strongest asset easy to find from relevant pages.',
    basis: 'Coverage of three asset categories from supplied evidence only. Page availability, link quality and citation performance were not measured.',
  };
}

const EXCLUDED = new Set(['head', 'script', 'style', 'noscript', 'template', 'svg', 'math', 'canvas', 'iframe', 'object', 'embed', 'select', 'textarea', 'nav', 'aside', 'footer']);
const BLOCKS = new Set(['main', 'article', 'section', 'header', 'div', 'address', 'blockquote', 'pre', 'p', 'li', 'dt', 'dd', 'figcaption', 'summary', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const MAX_NODES = 40_000;
const MAX_DEPTH = 160;
const normal = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();

function excluded(node) {
  const at = node.attribs || {};
  if (EXCLUDED.has(node.name) || own(at, 'hidden') || String(at['aria-hidden']).trim().toLowerCase() === 'true') return true;
  if (['navigation', 'complementary', 'contentinfo'].includes(String(at.role).trim().toLowerCase())) return true;
  if (node.name === 'header' && node.parent?.name === 'body') return true;
  const style = String(at.style || '').replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase();
  return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden|opacity\s*:\s*(?:0(?:\.0+)?|\.0+|0%))\s*(?:!\s*important\s*)?(?:;|$)/.test(style);
}

function rawBodyRuns(input) {
  const $ = cheerio.load(input);
  const body = $('body').get(0);
  const all = []; const main = [];
  let haveMain = false; let nodes = 0;
  const stack = [{ node: body, selected: false, depth: 0, exit: false }];
  while (stack.length) {
    const frame = stack.pop();
    const { node, depth, exit } = frame;
    if (!node) continue;
    if (exit) {
      all.push('\0');
      if (frame.selected) main.push('\0');
      continue;
    }
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new RangeError('HTML structure is too large to inspect.');
    if (node.type === 'text') {
      all.push(node.data);
      if (frame.selected) main.push(node.data);
      continue;
    }
    if (!node.name || excluded(node)) continue;
    const isMain = node.name === 'main' || String(node.attribs?.role).trim().toLowerCase() === 'main';
    const selected = frame.selected || isMain;
    haveMain ||= isMain;
    if (node.name === 'br') { all.push(' '); if (selected) main.push(' '); }
    if (BLOCKS.has(node.name) || isMain) {
      all.push('\0');
      if (selected) main.push('\0');
      stack.push({ node, depth, selected, exit: true });
    }
    let children = node.children || [];
    if (node.name === 'details' && !own(node.attribs || {}, 'open')) {
      const summary = children.find(c => c.name === 'summary');
      children = summary ? [summary] : [];
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth: depth + 1, selected, exit: false });
  }
  // Raw inline text is concatenated as it is in HTML; actual block boundaries
  // prevent unrelated headings/paragraphs from satisfying a single phrase.
  const runs = (haveMain ? main : all).join('').split('\0').map(normal).filter(Boolean);
  return { runs, region: haveMain ? 'main' : 'body' };
}

/**
 * Input: {html: raw HTML response source, expected: string[]}. Positive evidence
 * is a full, normalized phrase within a single raw visible-text block; markup
 * in scripts/templates or explicit hidden trees is not evidence. CSS files,
 * client rendering, HTTP status, bot accessibility and citations are not tested.
 */
export function analyzeAnswerVisibility({ html, expected } = {}) {
  const issues = [];
  if (!Array.isArray(expected) || !expected.length || expected.length > MAX_ANSWER_PHRASES) {
    issues.push(`Provide 1 to ${MAX_ANSWER_PHRASES} expected answer phrases.`);
  }
  const unique = new Map();
  for (const [i, value] of (Array.isArray(expected) && expected.length <= MAX_ANSWER_PHRASES ? expected : []).entries()) {
    const phrase = typeof value === 'string' ? value.trim() : '';
    const normalized = phrase.length <= 240 ? normal(phrase) : '';
    if (wordCount(normalized) < 2) { issues.push(`Phrase ${i + 1}: use at least two words and at most 240 characters.`); continue; }
    if (unique.has(normalized)) { issues.push(`Phrase ${i + 1}: duplicate after normalization.`); continue; }
    unique.set(normalized, phrase);
  }
  if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_RAW_HTML_BYTES) {
    issues.push('Provide raw HTML within the 256 KiB limit. A cropped or absent response is not evidence.');
  } else if (!/<(?:[a-z][\w:-]*(?:\s|\/?>)|!doctype\s)/i.test(html)) {
    issues.push('Paste the original HTML response, not rendered text or a URL.');
  }
  const basis = 'Checks supplied raw HTML text only. External CSS, JavaScript rendering, crawl access and search citations were not measured.';
  const ask = 'Copy raw View Page Source or a saved, authorized raw HTML capture and list the exact core answer phrases to check.';
  const insufficient = () => ({ status: 'insufficient', matched: 0, total: unique.size, region: null, checks: [], issues, nextAction: ask, basis });
  // Invalid expectations must never be reported as a passing subset.
  if (issues.length) return insufficient();
  let evidence;
  try { evidence = rawBodyRuns(html); } catch {
    issues.push('HTML could not be parsed safely within the structure limits.');
    return insufficient();
  }
  const haystacks = evidence.runs.map(run => ` ${run} `);
  const checks = [...unique].map(([normalized, phrase]) => {
    const matched = haystacks.some(run => run.includes(` ${normalized} `));
    return {
      phrase,
      status: matched ? 'present' : 'missing',
      action: matched ? 'Keep this answer in the initial main content and recheck View Page Source after editing.'
        : 'Open View Page Source and search for this phrase. If it appears only after rendering, put the verified answer in the initial server-rendered main content and check again.',
    };
  });
  const matched = checks.filter(r => r.status === 'present').length;
  return {
    status: matched === checks.length ? 'present' : 'missing',
    matched, total: checks.length, region: evidence.region, checks, issues, basis,
    nextAction: checks.find(r => r.status === 'missing')?.action || 'Recheck View Page Source after the next content or template update.',
  };
}
