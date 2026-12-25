// Reporting extras (GHL parity wave 2, lane 18): Call report (GHL-371, REA-027), Ad reports for Google Ads and Meta (GHL-365..368,
// 017) and Bulk SMS (GHL-078). Reads on GET; writes are POSTs with an `action` (viewers get 403 from security.permissionFor).
// Syncing ads, saving ad settings and sending a bulk text are owner/admin actions. Our own rows only; $0 per load.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { can as fieldCan } from '../field/team.js';
import * as calls from '../crm/call-report.js';
import * as callsLog from '../crm/calls.js';
import * as ads from '../crm/ads.js';
import * as bulk from '../crm/bulk-sms.js';
import { COLUMNS as AD_COLUMNS, DEFAULT_COLUMNS as AD_DEFAULT } from '../crm/ads-rules.js';
import { listSmartLists } from '../crm/depth.js';
import * as crm from '../crm/store.js';
import { localToIso } from '../crm/calendar.js';
import { tzFor } from '../field/settings.js';
import { adsConfigured, keyNames } from '../integrations/ads-insights.js';
import { config } from '../config.js';

const src = () => ({ name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const noProject = { state: 'empty', message: 'Create a project first.' };
async function run(ctx, vm, actions, owner, done) {
  const req = ctx.req; const b = req.query;
  if (req.method !== 'POST') return null;
  const action = String(b.action || '');
  if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; return action; }
  if (owner.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; return action; }
  try { vm.result = await actions[action](); vm.flash = done[action]; vm.redirect = link(ctx, ctx.path, { saved: action }); }
  catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
  return action;
}

// ---------- Call report ----------
registerTool('crm/call-report', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const b = ctx.req.query;
  const opts = { range: b.range, direction: b.direction, disposition_id: b.outcome };
  const vm = { state: 'ok', view: 'crm-call-report', headStyle: 'crm', source: src() };
  let rep;
  try { rep = await calls.callReport(s, opts); } catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const columns = calls.pickColumns(b.columns);
  const page = calls.paged(rep, b.page);
  vm.kpis = [{ label: 'Calls', value: rep.totals.calls }, { label: 'Inbound', value: rep.totals.inbound }, { label: 'Outbound', value: rep.totals.outbound }, { label: 'Minutes', value: rep.totals.minutes }, { label: 'Average minutes', value: rep.totals.avg_minutes ?? '—' }];
  vm.tables = [{ title: 'Calls by outcome', columns: [{ key: 'outcome', label: 'Outcome' }, { key: 'calls', label: 'Calls', kind: 'int' }], rows: rep.byOutcome }, { title: 'Top callers', columns: [{ key: 'contact', label: 'Contact' }, { key: 'phone', label: 'Phone' }, { key: 'calls', label: 'Calls', kind: 'int' }, { key: 'minutes', label: 'Minutes', align: 'right' }], rows: rep.topCallers }];
  vm.head = { title: 'Call report', tabs: [{ label: 'Call report', href: link(ctx, '/crm/call-report'), active: true }, { label: 'Ad reports', href: link(ctx, '/crm/ads-report'), active: false }], actions: [{ label: 'Download the list', href: link(ctx, '/crm/export/calls.csv', { range: rep.range, direction: b.direction || '', outcome: b.outcome || '', columns: columns.join(',') }) }] };
  vm.extra = { rep, page, columns, allColumns: calls.COLUMNS, ranges: Object.keys(calls.RANGES), range: rep.range, direction: ['inbound', 'outbound'].includes(b.direction) ? b.direction : '', outcome: b.outcome || '', outcomes: await callsLog.listDispositions(s, { includeArchived: true }) };
  return vm;
}, { cost: 'local' });

// ---------- Ad reports ----------
const AD_TABS = [['google', 'Google Ads'], ['meta', 'Meta Ads'], ['settings', 'Settings']];
registerTool('crm/ads-report', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const b = ctx.req.query;
  const tab = AD_TABS.some(([k]) => k === b.tab) ? b.tab : 'google';
  const vm = { state: 'ok', view: 'crm-ads-report', headStyle: 'crm', source: src() };
  ctx.path = '/crm/ads-report';
  const acted = await run(ctx, vm, { 'sync': () => ads.syncAds(s, b), 'save-settings': () => ads.saveAdSettings(s, b), 'tracked-url': async () => ({ url: ads.trackedUrl(b.url, (await ads.adSettings(s)).utm_template) }) },
    new Set(['sync', 'save-settings']), { sync: 'Synced.', 'save-settings': 'Settings saved.', 'tracked-url': 'Here is your tracked address.' });
  const hide = !(await fieldCan(s, 'money.view'));
  const settings = await ads.adSettings(s);
  const extra = { tab, tabs: AD_TABS, settings, hide, canManage: can(ctx.req.auth, 'admin'), providers: Object.fromEntries(ads.PROVIDERS.map((p) => [p, { label: ads.PROVIDER_LABEL[p], configured: adsConfigured(p), needs: keyNames[p].join(' and ') }])), ranges: Object.keys(ads.RANGES), allColumns: AD_COLUMNS, trackedUrl: vm.result?.url || '' };
  if (tab !== 'settings') {
    const columns = ads.pickColumns(b.columns ?? AD_DEFAULT);
    const rep = await ads.adReport(s, { provider: tab, range: b.range, page: b.page });
    // Only paging facts reach the page (and ?format=json): the money columns go out masked in extra.rows, never raw.
    Object.assign(extra, { rep: { total: rep.total, page: rep.page, pages: rep.pages }, columns, range: rep.range });
    const m = (c) => (hide ? 'Hidden' : c == null ? '—' : `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
    vm.kpis = [{ label: 'Spend', value: m(rep.totals.spend_cents) }, { label: 'Impressions', value: rep.totals.impressions }, { label: 'Clicks', value: rep.totals.clicks }, { label: 'CTR', value: rep.totals.ctr == null ? '—' : `${rep.totals.ctr}%` }, { label: 'Conversions', value: rep.totals.conversions }, { label: 'Leads here', value: rep.totals.leads }, { label: 'Cost per lead', value: m(rep.totals.cpl_cents) }];
    extra.rows = rep.rows.map((r) => ({ campaign: r.campaign, spend: m(r.spend_cents), impressions: r.impressions, clicks: r.clicks, ctr: r.ctr == null ? '—' : `${r.ctr}%`, cpc: m(r.cpc_cents), conversions: r.conversions, leads: r.leads, cpl: m(r.cpl_cents) }));
  }
  vm.head = { title: 'Ad reports', tabs: [{ label: 'Call report', href: link(ctx, '/crm/call-report'), active: false }, ...AD_TABS.map(([k, l]) => ({ label: l, href: link(ctx, '/crm/ads-report', { tab: k }), active: tab === k }))], actions: [] };
  vm.extra = extra;
  if (acted === 'tracked-url') delete vm.redirect; // the address is shown on this page, not on a redirect
  else if (vm.redirect) vm.redirect = link(ctx, '/crm/ads-report', { tab: b.provider || tab, saved: b.action });
  return vm;
}, { cost: 'local' });

// ---------- Bulk SMS ----------
registerTool('crm/bulk-sms', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx); const b = ctx.req.query;
  const vm = { state: 'ok', view: 'crm-bulk-sms', headStyle: 'crm', source: src() };
  ctx.path = '/crm/bulk-sms';
  await run(ctx, vm, { 'create-run': async () => {
      let start_at = b.start_at;
      if (!start_at && b.start_local) { const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(b.start_local)); if (!m) { const e = new Error('Choose a valid start time'); e.crm = true; e.statusCode = 400; throw e; } start_at = localToIso(m[1], m[2], await tzFor({ workspaceId: s.workspaceId })); }
      return bulk.createRun(s, { ...b, start_at, contact_ids: list(b.contact_ids) });
    }, 'cancel-run': () => bulk.cancelRun(s, b) }, new Set(['create-run', 'cancel-run']), { 'create-run': 'Batch scheduled. Each text goes through the normal consent check and stays a draft while SMS sending is off.', 'cancel-run': 'Batch cancelled.' });
  vm.extra = { runs: await bulk.listRuns(s), lists: await listSmartLists(s), contacts: (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })), canManage: can(ctx.req.auth, 'admin'), items: b.batch ? await bulk.runItems(s, b.batch, { carrier: config.crm.bulkSmsResults }).catch((e) => { if (!e.crm) console.error('bulk sms items failed:', e.message); return []; }) : [], run: b.batch || '' }; // ?batch=<id> (not ?run=, which means a paid run in every tool URL)
  if (config.crm.bulkSmsResults) { // GHL-333: carrier results per batch (flag off: none of these keys)
    const d = await bulk.runDelivery(s, vm.extra.runs.map((r) => Number(r.id)));
    vm.extra.runs = vm.extra.runs.map((r) => ({ ...r, delivered: d.get(Number(r.id))?.delivered ?? 0, failed: d.get(Number(r.id))?.failed ?? 0 }));
    vm.extra.carrier = true;
  }
  vm.kpis = [{ label: 'Batches', value: vm.extra.runs.length }];
  vm.head = { title: 'Bulk SMS', tabs: [], actions: [] };
  return vm;
}, { cost: 'local' });
