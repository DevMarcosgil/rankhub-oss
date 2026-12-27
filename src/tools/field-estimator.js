// Field > Instant Estimator (migration 258, src/field/estimator.js): the owner makes and turns off the public /estimate/<token>
// links and types their OWN price per roofing square for each material and slope band. Nothing is seeded. Reading needs
// money.view; every change needs money.edit. The page also says, in plain words, which of the three gates holds, so the owner
// knows why homeowners see "we will contact you" instead of a number. A link's address is shown once, when it is made.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as est from '../field/estimator.js';
import * as brand from '../field/estimator-brand.js';
import { MATERIALS, BANDS, GATE_REQUIRED } from '../field/estimator-core.js';
import * as egate from '../field/estimator-gate.js';
import * as feed from '../field/measurement-feed.js';
import { q } from '../db.js';
import { config } from '../config.js';
import { qrSvg } from '../field/qr.js';
import { qrPng } from '../field/qr-png.js';
import { iframeSnippet, scriptSnippet } from '../field/estimator-embed.js';
import { QUESTIONS, BAND_KEYS, BAND_LABEL, MAX_MATERIALS, shareKit, CRR_SHINGLE_NAME } from '../field/estimator-pages.js';

// Everything that needs the raw token is made here, once, while the owner still has it: the address, a QR code (SVG inline and a
// PNG data: link, so downloading never sends the token anywhere) and the two embed snippets.
function oneTimeKit(r, business = '') {
  const url = `${config.appUrl}${r.path}`;
  return { ...r, url, kit: shareKit({ business, url }), qr_svg: qrSvg(url, { scale: 4, title: 'Instant Estimator link' }), qr_svg_uri: `data:image/svg+xml;base64,${Buffer.from(qrSvg(url, { scale: 8 })).toString('base64')}`, qr_png_uri: `data:image/png;base64,${qrPng(url).toString('base64')}`, iframe: iframeSnippet(config.appUrl, r.token), script: scriptSnippet(config.appUrl, r.token) };
}

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Estimator links and prices belong to a project (one per brand or business).' };
const edit = (fn, what) => team.guard('money.edit', fn, what);
const DONE = {
  'create-link': 'Link made. Copy it now; it is shown once.', 'update-link': 'Link saved.', 'regen-link': 'New link made. The old one no longer works. Copy it now; it is shown once.',
  'set-active': 'Saved.', 'save-prices': 'Prices saved.', 'save-brand': 'Page look and extras saved.', 'save-flow': 'Results and contact rules saved.', 'save-materials': 'Materials saved.',
  'run-gate-vendor': 'Accuracy gate run recorded.', 'create-feed-order': 'Measurement feed order recorded.',
};
const ACTIONS = {
  'create-link': edit((b, s) => est.createEstimator(s, b), 'Making an estimator link'),
  'update-link': edit((b, s) => est.updateEstimator(s, b), 'Changing an estimator link'),
  'regen-link': edit((b, s) => est.regenerateEstimator(s, b), 'Replacing an estimator link'),
  'set-active': edit((b, s) => est.setEstimatorActive(s, b), 'Turning an estimator link on or off'),
  'save-prices': edit((b, s) => est.savePrices(s, b), 'Typing estimator prices'),
  'save-brand': edit((b, s) => brand.saveBrand(s, b), 'Changing an estimator link look and extras'),
  'save-flow': edit((b, s) => est.saveFlow(s, b), 'Changing what an estimator link shows and asks'),
  'save-materials': edit((b, s) => est.saveMaterials(s, b), 'Typing estimator materials'),
  // G-12: run the accuracy gate against the vendor measures already on jobs (dry_run=1 unless run=1).
  'run-gate-vendor': edit((b, s) => egate.runGateFromVendorMeasures({ workspaceId: s.workspaceId, runBy: s.userId, projectId: s.projectId, dryRun: String(b.run || '') !== '1' }), 'Running the estimator accuracy gate'),
  // G-11: record a measurement-feed order on a job (needs_config until a provider key is configured; sends nothing).
  'create-feed-order': edit((b, s) => feed.createFeedOrder({ scope: s, jobId: b.job_id, provider: b.provider }), 'Ordering a provider measurement'),
};
const ONE_TIME = new Set(['create-link', 'regen-link']); // the result carries a link shown once: no redirect

registerTool('field/estimator', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const req = ctx.req; const qy = req.query; const pid = ctx.project.id;
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'The Instant Estimator');
  const canEdit = await team.can(s, 'money.edit');
  let done = {};
  if (req.method === 'POST') {
    const action = String(qy.action || '');
    if (!ACTIONS[action]) done = { error: 'Unknown action', statusCode: 400 };
    else {
      try { done = { action, result: await ACTIONS[action](qy, s) }; } catch (e) { if (!e.crm) throw e; done = { action, error: e.message, statusCode: e.statusCode }; }
    }
  }
  const [links, prices, materialRows, gate, drawn, pickers, gateStatus, feedOrders] = await Promise.all([
    est.listEstimators(s), est.listPrices(s), est.listMaterials(s), est.gatePasses(s.workspaceId),
    q("SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND accuracy='verified'", [s.workspaceId]),
    brand.pickersFor(s),
    egate.gateStatus(s.workspaceId),
    feed.listFeedOrders(s),
  ]);
  const verified = Number(drawn[0]?.n || 0);
  const vm = {
    state: 'ok', view: 'field-estimator',
    kpis: [{ label: 'Links on', value: links.filter((l) => l.active).length }, { label: 'Leads captured', value: links.reduce((a, l) => a + l.leads, 0) }, { label: 'Leads shown a price', value: links.reduce((a, l) => a + l.priced, 0) }],
    source: { name: 'RankHub Instant Estimator (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: {
      can_edit: canEdit, links, prices, pickers, my_materials: materialRows, question_catalogue: QUESTIONS, band_keys: BAND_KEYS, band_labels: BAND_LABEL, max_materials: MAX_MATERIALS, materials: MATERIALS, bands: BANDS,
      gate: { passes: gate, verified, required: GATE_REQUIRED },
      gate_status: gateStatus,
      measurement_feed: { config: feed.feedConfig(), orders: feedOrders },
      has_prices: prices.length > 0,
      one_time: ONE_TIME.has(done.action) && !done.statusCode ? oneTimeKit(done.result, ctx.workspace?.name || '') : null,
      note: 'Homeowners always become a lead. A price range shows only when the accuracy gate passes, you typed a price for their roof type and slope, and a drawn roof area exists for their address. Otherwise they read "we will contact you with your estimate", or the pending sentence you typed on the link. A notice, print text and the measure hand-off are per link and start empty.',
      default_material_name: String(ctx.project.domain || '').replace(/^www\./, '').toLowerCase() === 'acmeroofing.example' ? CRR_SHINGLE_NAME : '',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.';
    if (!ONE_TIME.has(done.action)) vm.redirect = `/field/estimator?${new URLSearchParams({ project: String(pid), saved: done.action })}`;
  }
  return vm;
}, { cost: 'local' });
