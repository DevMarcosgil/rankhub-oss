// i18n-es-complete guard: the deep-surface Spanish completion must not silently regrow.
// Env is set before any app module loads; each test file is its own process (same pattern as
// test/i18n-es-app.flag.pure.test.js).
//
// AUDITED SET = every .ejs template under views/ EXCEPT:
//   - views/public/**  — customer-facing storefront/documents system (out of scope; the shipped
//     ES_APP documents catalog covers the customer document page), and
//   - views/tools/**   — the Classic deep tools pages: wired through tr() on this branch but their
//     catalog entries are a documented follow-up (see docs/i18n-es-translation-inventory.md).
//     The parity test below also asserts that NO file outside views/tools/** lacks parity, so the
//     untranslated remainder can never silently spread to a new directory.
//   i18n-es-residual (Dec 15, 2026): three tools pages the production walk flagged by name are
//   PROMOTED out of the remainder into the audited set (parity + hardcoded scanner):
//   the Photos dashboard, the Classic photo gallery and the CRM workflow editor/list. The
//   remainder test pins the promoted list so it can only grow, never shrink back silently.
//
// Two guards:
//   1. Key parity — every literal passed to tr/bt/ct/crewTr/mnT/trL in the audited set has a
//      Spanish entry (missingFor with I18N_ES=1 is empty), plus the screenshot-surface contract:
//      the exact strings from the Dec 15 report (board KPIs, stage categories, Photos dashboard,
//      Más menu, Classic/ROS escape bar, Flows editor) resolve to Spanish, never English fallback.
//   2. Hardcoded-string scanner — raw prose text nodes and literal title/placeholder/aria-label/alt
//      attributes in the audited set must be routed through i18n, except the entries in
//      test/fixtures/i18n-es-hardcoded-allowlist.json (composition fragments split by scriptlets,
//      machine tokens such as {{contact.name}}, JSON examples, URL/email placeholders, and the
//      estimate-sketch editor's client-rendered labels). A NEW hardcoded string fails this test.
process.env.I18N_ES = '1';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { translator, missingFor } = await import('../src/i18n.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEWS = path.join(ROOT, 'views');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ejs')) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
  }
  return out;
}

const ALL_TEMPLATES = walk(VIEWS);
const PROMOTED = [
  'views/tools/field-dashboard.ejs', // Photos dashboard (Dec 15 walk: heading, footer, never, status values)
  'views/tools/field-photos.ejs', // Classic gallery + job Photos tab (walk: heading, Other group label)
  'views/tools/crm-workflows.ejs', // CRM workflow editor + list (walk: largely untranslated)
];
const AUDITED = ALL_TEMPLATES.filter((f) => !f.startsWith('views/public/') && (!f.startsWith('views/tools/') || PROMOTED.includes(f)));
const REMAINDER = ALL_TEMPLATES.filter((f) => f.startsWith('views/tools/') && !PROMOTED.includes(f));

const TR_LITERAL = /(?:\btr|\bbt|\bct|\bcrewTr|\bmnT|\btrL)\(\s*'((?:[^'\\]|\\.)*)'/g;
const unescapeKey = (s) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\').replace(/\\n/g, '\n');

function literalsOf(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const keys = new Set();
  let m;
  TR_LITERAL.lastIndex = 0;
  while ((m = TR_LITERAL.exec(src))) keys.add(unescapeKey(m[1]));
  return keys;
}

test('audited set is the whole non-public template tree plus the promoted tools pages', () => {
  assert.ok(AUDITED.length >= 500, `expected 500+ audited templates, got ${AUDITED.length}`);
  assert.ok(REMAINDER.length >= 200, `expected the views/tools remainder to be tracked, got ${REMAINDER.length}`);
});

test('key parity: every tr-family literal in the audited set has a Spanish entry', () => {
  const offenders = [];
  for (const f of AUDITED) {
    const missing = missingFor('es', [...literalsOf(f)]);
    if (missing.length) offenders.push(`${f}: ${missing.length} missing (e.g. ${JSON.stringify(missing[0])})`);
  }
  assert.deepEqual(offenders, [], 'templates with literals missing a Spanish entry:\n' + offenders.join('\n'));
});

test('key parity: the untranslated remainder is confined to views/tools minus the promoted pages', () => {
  // Any template outside views/tools/** and views/public/** that loses parity fails the test above;
  // this test pins the remainder boundary itself so it cannot quietly move, and pins the promoted
  // pages inside the audited set so a promoted surface can never slip back into the remainder.
  const toolsAll = ALL_TEMPLATES.filter((f) => f.startsWith('views/tools/'));
  assert.equal(REMAINDER.length, toolsAll.length - PROMOTED.length, 'remainder must be exactly views/tools minus the promoted pages');
  for (const f of PROMOTED) {
    assert.ok(ALL_TEMPLATES.includes(f), `${f} (promoted) must exist`);
    assert.ok(AUDITED.includes(f), `${f} must stay in the audited set`);
    assert.ok(!REMAINDER.includes(f), `${f} must not be in the remainder`);
  }
});

test('screenshot-surface contract: the Dec 15 reported strings resolve in Spanish', () => {
  const tr = translator('es');
  const contract = [
    // jobs board chrome + KPIs
    'Open jobs', 'Open value', 'Needs a price', 'Board view', 'List view', 'Bulk job actions',
    // stage category pills (code constants in src/field/board-view.js, translated via catalog)
    'Qualified and quoting', 'Sold and in production', 'Finished', 'Lost', 'New and incoming', 'Not a fit',
    // Photos dashboard
    'Photos (14 days)', 'Videos (14 days)', 'Jobs with no photos in 7 days', 'Activity by day, last 14 days',
    'Photos today', 'Open checklist items',
    // Classic/ROS escape bar
    'Viewing Classic mode', 'Switch back to ROS',
    // Flows editor chrome + client dict
    'Untitled Flow', 'Step Inspector', 'No executions recorded yet for this flow.', 'New Step',
  ];
  const fellBack = contract.filter((s) => tr(s) === s);
  assert.deepEqual(fellBack, [], 'strings still falling back to English: ' + fellBack.join(' | '));
});

test('English is identity for the new keys (no Spanish leaking to English users)', () => {
  const en = translator('en');
  for (const s of ['Open jobs', 'Qualified and quoting', 'Photos (14 days)', 'Viewing Classic mode']) {
    assert.equal(en(s), s);
  }
});

// --- i18n-es-residual: screenshot contract part 2 (the Dec 15 production walk, post-deploy) ------
// Every string the signed-in walk still found in English on production, pinned to a Spanish entry.
const CONTRACT2 = [
  // 1. Jobs board: bulk stage dropdown names + card relative-time words
  'Sold', 'In Progress', 'Completed', 'Incoming', 'Appt scheduled', 'Follow-up', 'Pre-production', 'Post-production', 'Unqualified',
  'just now', 'New to stage', '1 day in stage',
  // 2. Photos: source line, dashboard/gallery blurbs (ia.js, rendered via tr in page-head + m-head)
  'never', 'RankHub photos (own records)',
  'Photo activity by user and day, photos per job, jobs with no photos in 7 days and checklist progress.',
  'Photos of one job by stage and date: tag, move to another job, make a before/after pair, share, and the trash (restore within 30 days).',
  // 3. Más menu leftovers
  'Jobs Home', 'Job Board', 'Dispatch Calendar', 'Maintenance Plans', 'Facilities', 'Field Chat',
  'Job files', 'Photo Reports', 'Share Links', 'Material Orders', 'Sub Bids', 'Read a plan with AI',
  'Invoices & Estimates', 'Change order', 'Accounts Receivable', 'Accounts Payable', 'Company Expenses',
  'Time report', 'Report Builder', 'Team Activity',
  // 4. Classic job page: money card labels/subs, notes tab, loan option display text (values stay stored)
  'Total cost', 'Contract value', 'GP after labor',
  'A/R and invoice payments', 'job costing + A/P', 'price - total cost', 'price - received', 'losing money',
  'quote or canceled: owes nothing', 'price; no signed change orders', 'no price yet', 'picked bid option',
  'Shared with authorized team members for this job.', 'Private to this login and workspace.',
  'Take a job note…', 'Take a note…', 'No notes for this job yet.', 'Your notebook is empty.',
  'Draft', 'Applied', 'Approved', 'Progress draw funded (up to 50%)', 'Funded in full', 'Declined',
  // /library destinations (name + tagline render through tr in the library templates)
  'Every job, start to finish', 'The day at a glance', 'Calendars, dispatch and visits',
  'People, properties and history', 'Calls, texts and follow-ups', 'Photos, scans and measures',
  'Get paid, then the books', 'Get found, get called', 'Search and AI help', 'Everything, A to Z',
  // 5. CRM workflow editor + list: head tabs, KPIs, builder chrome, catalogue names
  'Builder', 'Enrollment History', 'Execution Logs', 'All workflows', 'Triggers & Actions', 'Contact trace',
  '+ Create workflow', 'Active enrollments', 'No trigger yet', 'End workflow',
  'Status:', 'live version', 'draft revision', 'Editing the draft never changes the live version.',
  'Trigger', 'When', 'Save trigger', 'Filters appear after you save a trigger that has them.',
  'Canvas', 'List', 'The canvas and the list edit the same draft.', 'Undo', 'Redo', 'Tools', 'Save', 'Publish',
  'Steps', 'No steps yet.', 'Add a step', 'Next', 'Publish draft', 'Advanced: edit the draft as JSON', 'Save draft',
  'Contact Changed', 'Send SMS', 'If / Else', 'Wait', 'Add Note', 'Create Contact', 'Manual enrollment',
  'Choose later', 'Any form', 'Any stage', 'Any calendar', 'Full screen', 'Exit full screen', 'Search actions',
];

test('screenshot contract part 2: the post-deploy walk strings resolve in Spanish', () => {
  const tr = translator('es');
  const fellBack = CONTRACT2.filter((s) => tr(s) === s);
  assert.deepEqual(fellBack, [], 'part-2 strings still falling back to English: ' + fellBack.join(' | '));
});

test('screenshot contract part 2: relative-time patterns substitute in Spanish', () => {
  const tr = translator('es');
  assert.equal(tr('{n} min ago', { n: 5 }), 'hace 5 min');
  assert.equal(tr('{n} h ago', { n: 14 }), 'hace 14 h');
  assert.equal(tr('{n} d ago', { n: 3 }), 'hace 3 d');
  assert.equal(tr('{n} days in stage', { n: 34 }), '34 días en la etapa');
  assert.equal(tr('{pct}% margin', { pct: 25 }), '25% de margen');
});

test('English is identity for the part-2 keys', () => {
  const en = translator('en');
  const fell = CONTRACT2.filter((s) => en(s) !== s);
  assert.deepEqual(fell, [], 'English must stay identity: ' + fell.join(' | '));
  assert.equal(en('{n} min ago', { n: 5 }), '5 min ago');
});

test('tool footer: Fetched/Cost labels join their values with a non-breaking space', async () => {
  // The Dec 15 walk read "ObtenidoDec 15…" and "Costo$0.00" — the label/value space collapsed.
  // The footer partial must join them with &nbsp; so the space can never collapse in either language.
  const ejs = (await import('ejs')).default;
  const src = fs.readFileSync(path.join(ROOT, 'views/partials/tool-foot.ejs'), 'utf8');
  const render = ejs.compile(src, {});
  const base = {
    uiMode: 'full', vm: { source: { name: 'RankHub photos (own records)', fetchedAt: new Date().toISOString(), cost: 0 }, computed: null, elapsedMs: null },
    auth: null, fmtLocal: () => 'Dec 15, 6:57 AM', fmt: () => '$0.00', plainPrices: (t) => t,
  };
  const es = render({ ...base, tr: translator('es') });
  assert.ok(es.includes('Obtenido&nbsp;'), 'Spanish Fetched label must be nbsp-joined to its value');
  assert.ok(es.includes('Costo&nbsp;'), 'Spanish Cost label must be nbsp-joined to its value');
  const en = render({ ...base, tr: translator('en') });
  assert.ok(en.includes('Fetched&nbsp;'), 'English Fetched label must be nbsp-joined to its value');
  assert.ok(en.includes('Cost&nbsp;'), 'English Cost label must be nbsp-joined to its value');
});

// --- hardcoded-string scanner -------------------------------------------------

function stripScriptlets(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const s = src.indexOf('<%', i);
    if (s < 0) { out += src.slice(i); break; }
    out += src.slice(i, s);
    const e = src.indexOf('%>', s);
    if (e < 0) break;
    i = e + 2;
  }
  return out;
}

function rawProseFindings(file) {
  let src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  src = src
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<option\b[^>]*>[\s\S]*?<\/option>/gi, '')
    .replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea>/gi, '');
  const findings = [];
  const text = stripScriptlets(src);
  for (const node of text.split(/<[^>]*>/)) {
    const t = node.replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const words = t.match(/[A-Za-z][A-Za-z'’-]*/g) || [];
    if (words.length >= 2) findings.push(t.slice(0, 90));
  }
  const attrRe = /(title|placeholder|aria-label|alt)="([^"<]{3,})"/g;
  let m;
  while ((m = attrRe.exec(text))) {
    const words = m[2].match(/[A-Za-z][A-Za-z'’-]*/g) || [];
    if (words.length >= 2) findings.push('@' + m[1] + '=' + m[2].slice(0, 80));
  }
  return findings;
}

test('no new hardcoded English UI strings in the audited set (allowlist only)', () => {
  const allow = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/i18n-es-hardcoded-allowlist.json'), 'utf8'));
  const allowed = new Set(allow.map((e) => e.file + '|' + e.text));
  const offenders = [];
  for (const f of AUDITED) {
    for (const t of rawProseFindings(f)) {
      if (!allowed.has(f + '|' + t)) offenders.push(`${f} :: ${t}`);
    }
  }
  assert.deepEqual(offenders, [], 'hardcoded strings not routed through i18n and not allowlisted:\n' + offenders.join('\n'));
});
