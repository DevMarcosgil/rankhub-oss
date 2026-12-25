// Classic crawl fix batch 2 (2026-12-20): Spanish residuals on the Business
// Center home. Root cause: src/ros/home-center.js built its static interface
// strings in English inside the data model, and both shells render several of
// them raw (no tr() in the template) — so in Spanish mode the money note
// ('Nothing in yet this week'), the Next Move button ('Open tasks'), the
// scorecard 'No goal', the sidebar groups ('Properties & Clients',
// 'Hubs & studios') and the date line ('Sunday, Dec 20', hardcoded en-US)
// stayed English. Fix contract: the loaders take the request language, the
// model is built through translator(lang), the date uses the outbound locale
// for that language, and every named string has a dictionary entry.
// Pure: catalog + model builder only.   node --test test/ui.home-center-es-residuals.pure.test.js
process.env.I18N_ES = '1'; // ES_APP (where the home-center labels live) joins only with the flag on — as in production
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { translator } = await import('../src/i18n.js');
const { buildHomeCenterModel } = await import('../src/ros/home-center.js');

const es = translator('es');
const NAMED = [
  'Nothing in yet this week',
  'Open tasks',
  'No goal',
  'Properties & Clients',
  'Hubs & studios',
];

test('every crawl-named residual has a Spanish dictionary entry', () => {
  for (const s of NAMED) assert.notEqual(es(s), s, `missing ES entry: ${s}`);
});

test('home-center model built with the ES translator renders Spanish notes and pulse', () => {
  const m = buildHomeCenterModel({
    tr: es,
    openJobs: 3,
    money: { weekInCents: 0, weekInNote: null, owedCents: 200700, owedCount: 2, owedOldestDays: 90, draftsCents: 500, draftsCount: 1 },
    pipeline: { needsBid: 1 },
    approvals: { count: 0 },
  });
  // weekInNote is produced by the loader through the same translator; here the
  // model-level contract is that a loader-supplied note passes through and the
  // model-composed strings (pulse, owed, drafts) come out translated.
  assert.match(m.pulse, /trabajos abiertos/, 'pulse uses the ES template');
  assert.match(m.money.owed.note, /^2 saldos abiertos/, 'owed note uses the ES template');
  assert.match(m.money.drafts.note, /con precio, sin enviar/, 'drafts note uses the ES template');
});

test('home-center source routes dates and strings through the request language', () => {
  const src = fs.readFileSync(new URL('../src/ros/home-center.js', import.meta.url), 'utf8');
  assert.ok(!src.includes("toLocaleDateString('en-US'"), 'no hardcoded en-US date in home-center.js');
  assert.match(src, /translator\(lang\)/, 'loaders build a translator from the request language');
  const saas = fs.readFileSync(new URL('../src/routes/saas.js', import.meta.url), 'utf8');
  const lib = fs.readFileSync(new URL('../src/routes/library.js', import.meta.url), 'utf8');
  assert.match(saas, /loadHomeCenterData\(\{[^}]*lang/, 'Classic caller passes the request language');
  assert.match(lib, /loadHomeCenterData\(\{[^}]*lang/, 'ROS caller passes the request language');
});
