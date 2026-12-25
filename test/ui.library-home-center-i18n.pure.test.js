// Batch 2 completion (2026-12-20): ROS home-center section labels stayed
// English in Spanish mode. Root cause: src/app.js registers the EJS engine
// with a default context of tr: identity, lang: 'en'; reply.page (Classic)
// swaps in translator(req.lang) per request, but the ROS library routes in
// src/routes/library.js render with reply.view directly and shell()'s base
// locals carried no tr/lang — so every template-side tr() in
// views/library/home-center.ejs (and layout-library.ejs) fell back to the
// identity translator. Batch 2 (df2f68ff) pre-translated the model strings,
// which is why the hero/attention copy translated but the labels did not.
// Fix contract: library.js imports translator from ../i18n.js and shell()'s
// base carries tr: translator(req.lang), lang: req.lang, so every library
// view spreading base renders in the request language. Three ROS-only label
// strings ('Home · Business Center', 'Approvals need your tap', 'Aging:')
// had no dictionary entry at all and gained one in the home-center ES_APP
// block (Classic phrases the same spots with different source strings).
// Pure: renders the real template with the locals the route actually builds —
// the tr/lang below are derived from the library.js source, so on the
// pre-fix tree they resolve to the engine defaults and this test fails.
//   node --test test/ui.library-home-center-i18n.pure.test.js
process.env.I18N_ES = '1'; // ES_APP (where the home-center labels live) joins only with the flag on — as in production
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
const { translator, identity } = await import('../src/i18n.js');
const { buildHomeCenterModel } = await import('../src/ros/home-center.js');
const { icon } = await import('../src/ui/icons.js');

const libSrc = fs.readFileSync(new URL('../src/routes/library.js', import.meta.url), 'utf8');
const shellSrc = libSrc.slice(libSrc.indexOf('const shell = (req)'), libSrc.indexOf('const rosProjects'));

// What the /library route actually puts in front of the template: the engine
// defaultContext (tr: identity, lang: 'en') unless shell()'s base overrides.
const routeTr = (lang) => (/tr:\s*translator\(req\.lang\)/.test(shellSrc) ? translator(lang) : identity);
const routeLang = (lang) => (/lang:\s*req\.lang/.test(shellSrc) ? lang : 'en');

const fixture = {
  project: { id: 2, name: 'Acme Roofing' },
  dateLabel: 'Sunday, Dec 20',
  openJobs: 77,
  money: { weekInCents: 0, weekInNote: 'Nothing in yet this week', owedCents: 200700, owedCount: 2, owedOldestDays: 90, draftsCents: 930000, draftsCount: 53 },
  pipeline: { needsBid: 54, bidSubmitted: 20, bidsOutCents: 2481000, scheduled: 0, aging: { code: '26-121-Roy', days: 57, jobId: 294 } },
  approvals: { count: 6, top: { id: 242, title: 'AI-drafted SOP' } },
  attention: [{ tone: 'amber', title: 'Estimate #11 unsent — 72 days', sub: 'Draft', actionLabel: 'Open', href: '/ros/estimates?project=2' }],
  nextMove: { title: 'Price 26-121-Roy today — or close it.', sub: '57 days unpriced.', href: '/field/job?project=2&job=294', cta: 'Open the job' },
};

const viewFile = new URL('../views/library/home-center.ejs', import.meta.url).pathname;
async function render(lang, trOverride) {
  const homeCenter = buildHomeCenterModel({ ...fixture, tr: translator(lang) });
  const locals = {
    icon, asset: (p) => p, // engine defaultContext pieces the template touches
    tr: trOverride || routeTr(lang), lang: routeLang(lang),
    homeCenter, shelfPages: [], projects: [],
  };
  return ejs.renderFile(viewFile, locals, {});
}

const ES_LABELS = [
  'Inicio · Centro de negocios', 'Dinero', 'Esta semana', 'Te deben',
  'Borradores sin enviar', 'Oportunidades', 'Necesita cotización',
  'Cotización enviada', 'En cotizaciones', 'Programado', 'Antigüedad:',
  'días en Necesita cotización, sin precio aún.', 'Esperando tu decisión',
  'Aprobaciones esperando tu decisión', 'Necesita atención',
  'Siguiente paso', 'Aplicaciones',
];
const EN_LABELS = [
  'Home · Business Center', 'Money', 'In this week', 'Owed to you',
  'Unsent drafts', 'Pipeline', 'Needs Bid', 'Bid Submitted', 'Out in bids',
  'Scheduled', 'Waiting on you', 'Approvals need your tap',
  'Needs attention', 'Next Move', 'Apps',
];

test('library.js wires the request-language translator into shell() base locals', () => {
  assert.match(libSrc, /import \{[^}]*\btranslator\b[^}]*\} from '\.\.\/i18n\.js'/, 'library.js imports translator from ../i18n.js');
  assert.match(shellSrc, /tr:\s*translator\(req\.lang\)/, 'shell() base carries tr: translator(req.lang)');
  assert.match(shellSrc, /lang:\s*req\.lang/, 'shell() base carries lang: req.lang');
});

test('ROS home-center renders its section labels in Spanish when the request language is es', async () => {
  const html = await render('es');
  for (const s of ES_LABELS) assert.ok(html.includes(s), `missing Spanish label in ROS home-center: ${s}`);
  for (const s of ['Home · Business Center', 'In this week', 'Owed to you', 'Unsent drafts', 'Approvals need your tap']) {
    assert.ok(!html.includes(s), `English label leaked into the Spanish ROS home-center: ${s}`);
  }
});

test('ROS home-center in English is byte-identical to the engine-default rendering', async () => {
  const viaRoute = await render('en');
  const viaDefaults = await render('en', identity);
  assert.equal(viaRoute, viaDefaults, 'English rendering must not change');
  for (const s of EN_LABELS) assert.ok(viaRoute.includes(s), `missing English label: ${s}`);
});
