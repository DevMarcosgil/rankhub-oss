// Claim-page rules (the desktop app's claim screens, from the gap rows we have). No prices and no
// vendor lists live here. Coverages are the four letters the policy card names. A blank name or a
// blank deductible is not copied onto an estimate. Nothing in this file writes a total.

export const COVERAGE_KEYS = ['A', 'B', 'C', 'D'];
export const FORM_KINDS = ['authorization', 'completion', 'other'];
// Labels for the two forms the gap row names. The body stays empty until someone types it.
export const FORM_KIND_LABEL = { authorization: 'Authorization', completion: 'Certificate of completion', other: 'Other' };

function bad(message) {
  const e = new Error(message);
  e.statusCode = 400;
  e.crm = true;
  throw e;
}

export function coverageKey(v) {
  const k = String(v ?? '').trim().toUpperCase();
  if (!COVERAGE_KEYS.includes(k)) bad('Coverage must be A, B, C or D.');
  return k;
}

export function keysOf(v) {
  let list = v;
  if (typeof v === 'string' && v.trim().startsWith('[')) {
    try { list = JSON.parse(v); } catch { bad('Coverage must be A, B, C or D.'); }
  }
  const parts = Array.isArray(list) ? list : String(list ?? '').split(/[,\s]+/);
  const keys = [...new Set(parts.map((x) => String(x).trim()).filter(Boolean).map(coverageKey))];
  if (!keys.length) bad('Tick at least one coverage.');
  return keys;
}

export function checkPolicyDates(effective, expires) {
  const a = effective || null;
  const b = expires || null;
  if (a && b && a > b) bad('The effective date is after the end date.');
  return { effective: a, expires: b };
}

export function formKind(v) {
  const k = String(v ?? '').trim();
  if (!FORM_KINDS.includes(k)) bad('Form must be authorization, completion or other.');
  return k;
}

export function formTitle(kind, title) {
  const t = String(title ?? '').trim();
  if (t) return t.slice(0, 120);
  if (kind === 'other') bad('Type a name for this form.');
  return FORM_KIND_LABEL[kind];
}

export function assignmentReady(originator, firm) {
  if (!String(originator || '').trim() && !String(firm || '').trim()) bad('Type who sent it or the firm it was sent to.');
}

// Copies stored policy coverages onto an estimate's coverage list. A key already on the estimate
// stays as it is unless replace is set. The limit and deductible come from the stored row only.
export function mergeCoverages(existing, picked, { replace = false } = {}) {
  const out = (Array.isArray(existing) ? existing : []).map((c) => ({ ...c }));
  const added = [];
  const skipped = [];
  const replaced = [];
  for (const p of picked) {
    const row = {
      key: p.key,
      name: p.name,
      type: '',
      limit_cents: p.limit_cents == null ? null : p.limit_cents,
      deductible_cents: p.deductible_cents,
    };
    const i = out.findIndex((c) => c.key === p.key);
    if (i < 0) { out.push(row); added.push(p.key); }
    else if (replace) {
      out[i] = { ...out[i], name: row.name, limit_cents: row.limit_cents, deductible_cents: row.deductible_cents };
      replaced.push(p.key);
    } else skipped.push(p.key);
  }
  return { coverages: out, added, skipped, replaced };
}

export function readyToCopy(row) {
  if (!String(row?.name || '').trim()) bad(`Type a name for coverage ${row?.key || ''} before using it.`.replace('  ', ' '));
  if (row?.deductible_cents == null) bad(`Type a deductible for coverage ${row.key} before using it. Type 0 if there is none.`);
}

function stamp(v) {
  if (v == null || v === '') return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

// One list of photos, files, filled forms and notes, newest first. q matches the title.
export function documentationRows({ photos = [], documents = [], forms = [], notes = [] } = {}, q = '') {
  const rows = [
    ...photos.map((p) => ({ kind: 'photo', id: Number(p.id), title: p.caption ? String(p.caption) : 'Photo', at: stamp(p.at), href: p.href || '' })),
    ...documents.map((d) => ({ kind: 'document', id: Number(d.id), title: String(d.name || 'File'), at: stamp(d.at), href: d.href || '' })),
    ...forms.map((f) => ({ kind: 'form', id: Number(f.id), title: String(f.title || 'Form'), at: stamp(f.at), href: f.href || '' })),
    ...notes.map((n) => ({ kind: 'note', id: Number(n.id), title: String(n.said || ''), at: stamp(n.at), href: n.href || '' })),
  ];
  const needle = String(q || '').trim().toLowerCase();
  const filtered = needle ? rows.filter((r) => r.title.toLowerCase().includes(needle)) : rows;
  return filtered.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id));
}

const HIDDEN = 'hidden';
export function redactClaim(extra) {
  const out = { ...extra, money_hidden: true };
  out.math = null;
  out.coverages = (extra.coverages || []).map((c) => ({ ...c, limit_cents: null, deductible_cents: null, limit_label: HIDDEN, deductible_label: HIDDEN }));
  if (out.claim) {
    const c = { ...out.claim };
    for (const k of Object.keys(c)) if (k.endsWith('_cents')) c[k] = null;
    out.claim = c;
  }
  return out;
}

// Claim notes are free text. A role without money.view already has "$1,500" masked (team.maskMoneyText). On claim pages
// an amount typed without "$" is masked too (owner decision 2026-11-12). Without the sign an amount is a guess, so this
// masks a number that reads as money: thousands commas (1,500), two decimals (2500.00), a money unit after it
// (1500 dollars, 12k), or a money word beside it (deductible 1500, paid 800, a 1500 deductible). Dates, times and
// counts (11/12/2026, 3:30, paid 30 days ago) stay. A bare number with no such cue ("offered him 1500 flat") is not
// recognised; over-masking a check or invoice number is the accepted cost.
const BARE = String.raw`\d+(?:,\d+)*(?:\.\d+)?`;
const NOT_A_COUNT = String.raw`(?![\d/:-]|[.,]\d|\s?(?:days?|weeks?|months?|years?|hrs?|hours?|mins?|minutes?|times?|sq|squares?|ft|feet|in|inch(?:es)?|am|pm|%)(?![a-z]))`;
const MONEY_BEFORE = 'deductible|limit|paid|pays?|payment|price|priced|costs?|total|amount|check|acv|rcv|depreciation|supplement|estimate|invoice|balance|owed?|owes|due|offer(?:ed)?|quote[ds]?|settle(?:d|ment)?|approved|denied|worth|fee|premium|holdback|overhead|profit';
const MONEY_AFTER = 'deductible|payment|supplement|depreciation|holdback|premium';
const BARE_RULES = [
  [/(?<![\d.])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d/:-])/g, () => '***'],
  [/(?<![\d.,])\d+\.\d{2}(?![\d.])/g, () => '***'],
  [new RegExp(String.raw`(?<![\d.,/:-])${BARE}(\s?(?:k|usd|dollars?|bucks|grand|cents?))(?![a-z])`, 'gi'), (_, unit) => `***${unit}`],
  [new RegExp(String.raw`\b(${MONEY_BEFORE})\b((?:\s+(?:of|is|was|at|for|to|about|around|approx\.?|approximately|only))*\s*(?:[:=]\s*)?)${BARE}${NOT_A_COUNT}`, 'gi'), (_, word, gap) => `${word}${gap}***`],
  [new RegExp(String.raw`(?<![\d.,/:-])${BARE}(\s+(?:${MONEY_AFTER}))(?![a-z])`, 'gi'), (_, word) => `***${word}`],
];
export function maskBareAmounts(text) {
  let out = String(text ?? '');
  for (const [rx, to] of BARE_RULES) out = out.replace(rx, to);
  return out;
}
