// JobNimbus parity batch 6 (migration 109), loaded after field.js and crm-payments.js (src/tools/index.js) so it can
// wrap their handlers: a later registerTool for the same key wins, so nothing in those files changes behaviour.
//   A. Insurance tab on /field/job (tab key `insurance`) + insurance columns in the Job Board CSV.
//   C. Company settings (/field/settings: locations, branding, time zones, features + labs), the job's location
//      (Overview tab) and the board's location filter, Status, What's new and Mobile requirements pages.
// (B, documents money, lives in src/tools/crm-payments.js and src/crm/payments-extra.js.)
// Same request shape as src/tools/field.js: reads on GET, writes are POSTs with an `action` field (CSRF + Origin
// enforced by installSecurity), and ?format=json / REST / MCP get the same view model.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { registerTool, getTool } from './registry.js';
import { translator } from '../i18n.js'; // i18n-es-complete
import { can } from '../security.js';
import { config } from '../config.js';
import * as team from '../field/team.js';
import { arByJob, columnTotals, outstandingOf } from '../field/boards.js';
import * as insurance from '../field/insurance.js';
import * as settings from '../field/settings.js';
import { getProfile as getCompanyProfile } from '../field/workspace-profile.js';
import { getInvoiceFeePolicy, saveInvoiceFeePolicy } from '../field/roofr-invoice-fee.js';
import * as repSig from '../field/rep-signature.js'; // Roofr RX-w3-38 / RX-w3-39: typed signatures
import { documentBrand } from '../crm/doc-brand.js';
import * as driveGate from '../field/drive-gate.js'; // r10 drive (BUG-001): Company settings > Drive
import * as fieldStore from '../field/store.js';
import { q } from '../db.js';
import { readProjectBranding } from '../field/project-branding.js'; // per-project proposal branding (read side)
import { seedDailyFieldPack } from '../field/daily-pack-seed-run.js'; // 1-tap Daily Field Pack seeder (200 templates)
import { getImageQualityPrefs } from '../field/jn-image-quality.js'; // PR #772 JN-140: photo upload quality prefs
import { statusData, statusVm } from '../field/status.js';
import { mdToHtml } from '../field/documents.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const wrapTool = (key, fn) => { const prev = getTool(key)?.handler; registerTool(key, ctx => fn(ctx, prev), { cost: 'local' }); };
// Re-enter the wrapped handler as a plain GET so our action never reaches its own `perform`.
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
const backTo = (ctx, p, extra = {}) => `${p}?${new URLSearchParams({ ...(ctx.project ? { project: String(ctx.project.id) } : {}), ...extra, saved: String(ctx.req.query.action || '1') })}`;
const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
async function perform(ctx, fn) {
  try { return { action: String(ctx.req.query.action), result: await fn(ctx.req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action: String(ctx.req.query.action), error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, words, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = words[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
const denyWrite = (what, perm) => { const e = new Error(`${what} needs the "${perm}" permission. Ask the workspace owner to change your role on Team.`); e.crm = true; e.statusCode = 403; throw e; };

// ---- A. Insurance (JN-287, JN-290) + C. the job's location (JN-030) ----
const JOB_DONE = { 'save-insurance': 'Insurance saved.', 'set-location': 'Location saved.', 'record-claim-payment': 'Recorded as a payment received on the job (A/R).', 'credit-claim': 'Credit added to the job (A/R).' };
const JOB_TAB = { 'save-insurance': 'insurance', 'set-location': 'overview', 'record-claim-payment': 'insurance', 'credit-claim': 'insurance' };
// r11 BUG-018: claim money into A/R needs money.edit (it writes an A/R line); the key makes a double-click harmless.
const claimMoney = fn => async (b, s) => {
  if (!(await team.can(s, 'money.edit'))) denyWrite('Recording claim money on the job', 'money.edit');
  return fn(s, b);
};
const JOB_ACTIONS = {
  'save-insurance': async (b, s) => {
    if (!(await team.can(s, 'jobs.edit'))) denyWrite('Editing the claim', 'jobs.edit');
    if (!(await team.can(s, 'money.view'))) denyWrite('Editing the claim money', 'money.view');
    return insurance.saveInsurance(s, b, { moneyEdit: await team.can(s, 'money.edit') }); // #83: amounts need money.edit
  },
  'set-location': async (b, s) => {
    if (!(await team.can(s, 'jobs.edit'))) denyWrite('Changing the job', 'jobs.edit');
    return settings.setJobLocation(s, b);
  },
  'record-claim-payment': claimMoney(insurance.recordClaimPayment),
  'credit-claim': claimMoney(insurance.creditClaim),
};
wrapTool('field/job', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const qy = ctx.req.query;
  const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
  let vm; let done = {};
  if (JOB_ACTIONS[action]) {
    done = await perform(ctx, JOB_ACTIONS[action]);
    const jobId = Number(qy.job || qy.job_id || 0) || null;
    vm = await prev(asGet(ctx, { ...qy, job: jobId ? String(jobId) : undefined }));
    finish(vm, done, JOB_DONE, jobId && !done.statusCode ? backTo(ctx, '/field/job', { job: String(jobId), tab: JOB_TAB[action] }) : null);
  } else vm = await prev(ctx);
  if (vm.state !== 'ok' || !vm.extra?.record) return vm;
  const s = scopeOf(ctx);
  vm.extra.features = await settings.features(s.workspaceId);
  if (qy.tab === 'insurance' && vm.extra.features['jobs.insurance_tab']) {
    vm.extra.tab = 'insurance';
    vm.extra.insurance = { ...(await insurance.readInsurance(s, vm.extra.record.job.id)), claim_statuses: insurance.CLAIM_STATUSES, supplement_statuses: insurance.SUPPLEMENT_STATUSES, loss_types: insurance.LOSS_TYPES, money: insurance.MONEY };
    if (done.statusCode) Object.assign(vm.extra.insurance, { error: done.error });
    // #83: claim amounts (deductible, ACV, RCV, depreciation, supplement) are money. Without money.view the tab keeps
    // the carrier, claim number, adjuster and status; every *_cents value and the computed figures go.
    if (vm.extra.money_hidden) {
      const c = vm.extra.insurance.claim || {};
      for (const k of Object.keys(c)) if (/_cents$/.test(k)) c[k] = null;
      vm.extra.insurance.math = null; vm.extra.insurance.money_hidden = true;
    } else {
      // r11 BUG-018: the A/R lines the claim already produced, and a fresh one-time key per form on this page.
      vm.extra.insurance.ar_lines = await insurance.claimArLines(s, vm.extra.record.job.id);
      vm.extra.insurance.can_record = await team.can(s, 'money.edit');
      vm.extra.insurance.keys = { acv: crypto.randomUUID(), deductible: crypto.randomUUID(), credit: crypto.randomUUID() };
    }
  }
  if (vm.extra.tab === 'overview') vm.extra.locations = await settings.listLocations(s.workspaceId, { all: true });
  return vm;
});

// Job Board: ?location=<id> (0 = no location) filters the cards; every job as CSV with its claim
// (?format=csv&table=N). Job IDs, location and claim fields only, no customer data.
wrapTool('field/board', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm.state !== 'ok' || !vm.extra?.jobs) return vm;
  const s = scopeOf(ctx); const qy = ctx.req.query; const x = vm.extra;
  const [features, locations] = await Promise.all([settings.features(s.workspaceId), settings.listLocations(s.workspaceId, { all: true })]);
  const before = x.jobs.length;
  x.jobs = x.jobs.filter(j => !j.deleted_at); // trash (peer batch), when the column exists
  if (features['jobs.location_filter'] && locations.length) {
    vm.extra.locations = locations;
    const want = qy.location === undefined || qy.location === '' ? null : Number(qy.location);
    if (want !== null && Number.isInteger(want) && want >= 0) {
      vm.extra.location = want;
      vm.extra.jobs = vm.extra.jobs.filter(j => (want === 0 ? j.location_id == null : Number(j.location_id) === want));
      // Same rule as the base board (src/tools/field.js): a job is open when its status has no workflow status row or
      // the row's kind is open/won, so a custom "Lost" or "Closed" status never counts as open.
      const rows = vm.extra.status_rows || [];
      const kindOf = label => (rows.find(st => st.label === label) || {}).kind;
      const open = vm.extra.jobs.filter(j => !j.status || ['open', 'won'].includes(kindOf(j.status) || 'open'));
      const by = { 'Open jobs': open.length, 'Open value': fieldStore.money(open.reduce((a, j) => a + Number(j.price_cents || 0), 0)), 'Needs a price': open.filter(j => j.price_cents == null).length };
      // i18n-es-complete: the base board already translated the KPI labels; match either form.
      const trB = translator(ctx.req?.lang); for (const key of Object.keys(by)) by[trB(key)] = by[key];
      for (const k of vm.kpis || []) if (k.label in by) k.value = by[k.label];
    }
  }
  // By this point My jobs, the billing preset and location filtering have all run.
  // Use their final job set for every way the board lists a job, including JSON and exports.
  const visibleIds = new Set(x.jobs.map(j => Number(j.id)));
  if (x.list_grid) {
    x.list_grid.rows = x.list_grid.rows.filter(row => visibleIds.has(Number(row.id)));
    x.row_actions = Object.fromEntries(Object.entries(x.row_actions || {}).filter(([id]) => visibleIds.has(Number(id))));
  }
  if (x.jobs.length !== before) {
    const other = new Set(x.other_status_jobs || []);
    const placed = x.computed ? x.jobs : x.jobs.map(job => other.has(job.id) ? { ...job, status: '__other' } : job);
    const outstanding = x.money_hidden ? {} : outstandingOf(await arByJob(s));
    x.columns = columnTotals(x.columns, placed, outstanding);
    if (x.money_hidden) for (const col of x.columns) { col.price_cents = null; col.outstanding_cents = null; }
  }
  const claims = vm.extra.money_hidden ? new Map() : await insurance.claimsByJob(s);
  const names = new Map(locations.map(l => [Number(l.id), l.name]));
  vm.tables = [...(vm.tables || []), { title: 'Jobs', columns: insurance.JOB_CSV_COLUMNS, rows: insurance.jobCsvRows(vm.extra.jobs, claims, names), rowActions: false }];
  vm.extra.jobs_csv_table = vm.tables.length - 1;
  return vm;
});

// ---- C. Company settings: locations, branding, time zones, features + labs ----
// r10 drive (BUG-001): the Drive tab is the per-project opt-in for the Jobs Drive copies (photos, documents, signed
// proposals into the shared "02 Project Bids and Completed Work" folder). Default off; owner/admin only.
const SETTINGS_TABS = [['locations', 'Locations'], ['branding', 'Branding'], ['timezone', 'Time zone'], ['features', 'Features'], ['signature', 'Signatures'], ['fees', 'Invoice fees'], ['drive', 'Drive']];
const SETTINGS_DONE = { 'save-invoice-fee': 'Invoice fee policy saved.', 'delete-location': 'Location deleted.', 'save-location': 'Location saved.', 'save-branding': 'Branding saved. It shows on the estimate and invoice pages customers open.', 'save-project-branding': 'Project branding saved. It shows on this project\'s proposals and proposal PDFs.', 'seed-daily-pack': 'Daily Field Pack loaded for this project (drafts only, prices left blank).', 'set-workspace-tz': 'Workspace time zone saved.', 'set-feature': 'Feature saved.', 'set-drive-mirror': 'Drive copies saved for this project.', 'save-my-signature': 'Your signature is saved.', 'set-rep-signatures': 'Company representative signatures saved. They apply to proposals created from now on.' };
const ADMIN_ONLY = new Set(['save-invoice-fee', 'delete-location', 'save-location', 'save-branding', 'save-project-branding', 'seed-daily-pack', 'set-workspace-tz', 'set-feature', 'set-drive-mirror', 'set-rep-signatures']); // 'save-my-signature' is for everyone: it only ever writes the caller's own row
registerTool('field/settings', async (ctx) => {
  const req = ctx.req; const qy = req.query; const wid = ctx.workspace.id;
  const tab = SETTINGS_TABS.some(([k]) => k === qy.tab) ? qy.tab : 'locations';
  const isAdmin = can(req.auth, 'admin');
  const actions = {
    'save-invoice-fee': (b, s) => saveInvoiceFeePolicy(s, b),
    'save-location': b => settings.saveLocation(wid, b), 'delete-location': b => settings.deleteLocation(wid, b), 'save-branding': b => settings.saveBranding(wid, b),
    'set-workspace-tz': b => settings.setWorkspaceTz(wid, String(b.timezone || '')),
    'save-project-branding': b => (ctx.project ? settings.saveProjectBranding(wid, ctx.project.id, b) : Promise.reject(Object.assign(new Error('Pick a project first.'), { crm: true, statusCode: 400 }))),
    'seed-daily-pack': (b, s) => (ctx.project ? seedDailyFieldPack({ workspaceId: wid, projectId: ctx.project.id, brandKey: ctx.project.brand_key || null, userId: s.userId }) : Promise.reject(Object.assign(new Error('Pick a project first.'), { crm: true, statusCode: 400 }))),
    'save-my-signature': (b, s) => repSig.saveMySignature(s, b), // RX-w3-39: the user id comes from the session, never from the request
    'set-rep-signatures': b => repSig.setRepSignatures(wid, ['1', 'true', 'on'].includes(String(b.on))), // RX-w3-38 (owner/admin: ADMIN_ONLY)
    'set-feature': b => settings.setFeature(wid, b.key, ['1', 'true', 'on'].includes(String(b.on))),
    'set-drive-mirror': b => (ctx.project ? driveGate.setDriveMirror({ workspaceId: wid, projectId: ctx.project.id }, ['1', 'true', 'on'].includes(String(b.on))) : Promise.reject(Object.assign(new Error('Pick a project first.'), { crm: true, statusCode: 400 }))),
  };
  let done = {};
  if (req.method === 'POST') {
    const action = String(qy.action || '');
    if (!actions[action]) done = { error: 'Unknown action', statusCode: 400 };
    else if (ADMIN_ONLY.has(action) && !isAdmin) done = { action, error: 'Only an owner or admin can change company settings.', statusCode: 403 };
    else done = await perform(ctx, (b, s) => actions[action](b, s));
  }
  const link = extra => `/field/settings?${new URLSearchParams({ ...(ctx.project ? { project: String(ctx.project.id) } : {}), ...extra })}`;
  const [mySig, repOn, company] = tab === 'signature' ? await Promise.all([repSig.getMySignature(scopeOf(ctx)), repSig.repSignaturesOn(wid), ctx.project ? documentBrand({ workspace_id: wid, project_id: ctx.project.id, contact_id: null, field_job_id: null, snapshot: null }).then(b => b.name, () => ctx.workspace.name) : Promise.resolve(ctx.workspace.name)]) : [null, false, ''];
  const [locations, brand, features, wsTz, counts, driveOn] = await Promise.all([
    settings.listLocations(wid, { all: true }), settings.branding(wid), settings.features(wid),
    settings.tzFor({ workspaceId: wid }), ctx.project ? settings.jobCountsByLocation(scopeOf(ctx)) : new Map(),
    ctx.project ? driveGate.driveMirrorOn(wid, ctx.project.id) : false,
  ]);
  const vm = {
    state: 'ok', view: 'field-settings', headStyle: 'crm',
    head: { title: 'Company settings', tabs: SETTINGS_TABS.map(([k, l]) => ({ label: l, href: link({ tab: k }), active: tab === k })), actions: [] },
    kpis: [
      { label: 'Locations', value: locations.filter(l => l.active).length },
      { label: 'Time zone', value: wsTz, sub: 'workspace time zone' },
      { label: 'Features on', value: Object.values(features).filter(Boolean).length, sub: `of ${settings.FEATURES.length}` },
    ],
    source: source('RankHub workspace settings (own records)'),
    extra: {
      invoiceFeePolicy: tab === 'fees' && ctx.project && isAdmin ? await getInvoiceFeePolicy(scopeOf(ctx)) : null,
      tab, is_admin: isAdmin, locations, counts: Object.fromEntries(counts), branding: brand, features, feature_list: settings.FEATURES,
      project_branding: tab === 'branding' && ctx.project ? await readProjectBranding(q, wid, ctx.project.id, ctx.project.brand_key || null).catch(() => null) : null,
      image_quality_prefs: tab === 'branding' && ctx.project ? await getImageQualityPrefs(scopeOf(ctx)).catch(() => null) : null,
      signature: { company_policy: tab === 'signature' ? (await getCompanyProfile(wid)).proposal_rep_signature : null, mine: mySig, rep_on: repOn, company: company || '', caption: mySig ? repSig.signatureCaption(mySig, company) : '', max: repSig.MAX_SIGNATURE },
      tz: { workspace: wsTz, common: settings.COMMON_TZ }, max_logo_kb: settings.MAX_LOGO_BYTES / 1024,
      drive: { on: !!driveOn, project: ctx.project ? { id: ctx.project.id, name: ctx.project.name, domain: ctx.project.domain } : null },
    },
  };
  return finish(vm, done, SETTINGS_DONE, done.action && !done.statusCode ? backTo(ctx, '/field/settings', { tab }) : null);
}, { cost: 'local' });

// ---- C. Status (JN-269), What's new (JN-270), Mobile requirements (JN-220) ----
// /status is the same page without sign-in (src/routes/jn109.js); this is the signed-in, API-callable copy.
registerTool('field/status', async () => statusVm(await statusData()), { cost: 'local' });

const CHANGELOG = path.join(config.root, 'docs', 'CHANGELOG-field.md');
registerTool('field/whats-new', async () => {
  let md = '';
  try { md = fs.readFileSync(CHANGELOG, 'utf8'); } catch { return { state: 'empty', message: 'No release notes yet (docs/CHANGELOG-field.md is missing).' }; }
  return { state: 'ok', view: 'field-whats-new', headStyle: 'crm', head: { title: "What's new", tabs: [], actions: [] }, source: source('docs/CHANGELOG-field.md'), extra: { html: mdToHtml(md) } };
}, { cost: 'local' });

export const MOBILE = {
  browsers: [
    ['iPhone and iPad', 'Safari on iOS 16.4 or newer (16.4 is the first that lets a home-screen app show notifications). Chrome and Edge on iOS use Safari underneath, so the same version rule applies.'],
    ['Android', 'Chrome 110 or newer, or Samsung Internet 20 or newer.'],
    ['Computer', 'Current Chrome, Edge, Firefox or Safari. Older browsers may load pages but are not tested.'],
  ],
  steps: {
    ios: ['Open Jobs in Safari and sign in.', 'Tap the Share button (the square with an arrow).', 'Tap "Add to Home Screen", then Add.', 'Open Jobs from the new icon. It opens full screen, without the browser bar.'],
    android: ['Open Jobs in Chrome and sign in.', 'Tap the three-dot menu.', 'Tap "Add to Home screen" (or "Install app"), then Add.', 'Open Jobs from the new icon.'],
  },
  troubleshooting: [
    'A page will not load: check the signal, pull down to refresh, then sign in again if it asks.',
    'A form says "Reload this page and submit the form again": the page sat open too long. Reload it and send again; nothing was saved twice.',
    'Photos will not attach: allow the browser to use the camera and photos in the phone settings.',
    'Something looks broken: open the Status page (/status). If it says Degraded or Down, the problem is on our side.',
  ],
};
registerTool('field/mobile', async () => ({ state: 'ok', view: 'field-mobile', headStyle: 'crm', head: { title: 'Mobile requirements', tabs: [], actions: [] }, source: source('RankHub help'), extra: MOBILE }), { cost: 'local' });
