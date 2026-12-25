// Trigger Links (Marketing), QR Codes and URL Redirects (Sites) - GHL lane batch B6, laid out like GoHighLevel with our
// own words. Members create links and QR codes; owner/admin manage redirects and run the live redirect check, which
// only sends GET requests to the project's own website.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as sites from '../crm/sites.js';
import * as qrp from '../crm/qr-plus.js';
import * as cards from '../crm/card-pages.js';
import { config } from '../config.js';
import * as A from '../sites/analytics.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const sitesTabs = (ctx, active) => [
  { label: 'Forms', href: link(ctx, '/crm/forms'), active: false }, { label: 'Surveys', href: link(ctx, '/crm/forms', { tab: 'surveys' }), active: false },
  { label: 'Submissions', href: link(ctx, '/crm/forms', { tab: 'submissions' }), active: false },
  { label: 'QR Codes', href: link(ctx, '/crm/qr-codes'), active: active === 'qr' }, { label: 'URL Redirects', href: link(ctx, '/crm/url-redirects'), active: active === 'redirects' },
];
// BUG-069: an action may name its own flash (messages[action](result)); the default stays 'Saved.'.
async function run(ctx, vm, actions, owner, back, messages = {}) {
  const req = ctx.req;
  if (req.method !== 'POST') return;
  const action = String(req.query.action || '');
  if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; return; }
  if (owner.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; return; }
  try { vm.result = await actions[action](req.query, scopeOf(ctx)); vm.flash = messages[action] ? messages[action](vm.result) : 'Saved.'; if (back) vm.redirect = back(action, vm.result); }
  catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
}

registerTool('crm/trigger-links', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const vm = { state: 'ok', view: 'crm-trigger-links', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  await run(ctx, vm, { 'save-link': (b, s) => sites.saveLink(s, b), 'make-unsub-links': (b, s) => sites.makeUnsubscribeLinks(s, b) }, new Set(), () => link(ctx, '/crm/trigger-links', { saved: '1' }));
  const s = scopeOf(ctx); const q = ctx.req.query;
  const links = await sites.listLinks(s);
  const selected = links.find((l) => l.id === Number(q.link)) || null;
  vm.head = { title: 'Marketing', tabs: [{ label: 'Campaigns', href: link(ctx, '/crm/campaigns'), active: false }, { label: 'Templates', href: link(ctx, '/crm/conversations', { tab: 'snippets' }), active: false }, { label: 'Trigger Links', href: link(ctx, '/crm/trigger-links'), active: true }], actions: [{ label: '+ Add link', href: link(ctx, '/crm/trigger-links', { add: '1' }), primary: true }] };
  vm.kpis = [{ label: 'Links', value: links.length }, { label: 'Clicks', value: links.reduce((a, l) => a + Number(l.clicks), 0) }];
  vm.extra = { links, selected, stats: selected ? await sites.linkStats(s, selected.id) : [], adding: q.add === '1' };
  return vm;
}, { cost: 'local' });

registerTool('crm/qr-codes', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const vm = { state: 'ok', view: 'crm-qr-codes', headStyle: 'crm', source: { name: 'RankHub CRM (own records); drawn in the browser', fetchedAt: new Date().toISOString(), cost: 0 } };
  await run(ctx, vm, { 'save-qr': (b, s) => sites.saveQr(s, b), 'save-qr-bulk': (b, s) => sites.saveQrBulk(s, b), 'update-qr': (b, s) => sites.updateQr(s, b), 'delete-qr': (b, s) => sites.deleteQr(s, b),
    // lane L: each of these refuses with 404 when its own flag is off (src/crm/qr-plus.js, src/crm/card-pages.js)
    'create-qr-folder': (b, s) => qrp.createQrFolder(s, b), 'archive-qr-folder': (b, s) => qrp.archiveQrFolder(s, b), 'move-qr': (b, s) => qrp.moveQr(s, b), 'rename-qr': (b, s) => qrp.renameQr(s, b),
    'save-service-qr': (b, s) => qrp.saveServiceQr(s, b), 'save-rental-qr': (b, s) => qrp.saveRentalQr(s, b),
    'save-card': (b, s) => cards.saveCard(s, b), 'card-active': (b, s) => cards.setCardActive(s, b), 'card-qr': (b, s) => cards.makeCardQr(s, b) }, new Set(), () => link(ctx, '/crm/qr-codes', { saved: '1' }), { 'save-qr-bulk': (r) => `Made ${r.created} QR code${r.created === 1 ? '' : 's'}.`, 'rename-qr': (r) => `Renamed ${r.renamed} code${r.renamed === 1 ? '' : 's'}.`, 'move-qr': (r) => `Moved ${r.moved} code${r.moved === 1 ? '' : 's'}.` });
  const s = scopeOf(ctx);
  vm.head = { title: 'Sites', tabs: sitesTabs(ctx, 'qr'), actions: [{ label: '+ Add QR code', href: link(ctx, '/crm/qr-codes', { add: '1' }), primary: true }] };
  const allCodes = await sites.listQr(s);
  const folderId = config.crm.qrPlus ? String(ctx.req.query.folder ?? '') : '';
  const codes = folderId === 'none' ? allCodes.filter((c) => !c.folder_id) : folderId ? allCodes.filter((c) => String(c.folder_id) === folderId) : allCodes;
  vm.extra = { codes, qrFolders: await qrp.listQrFolders(s), folderId, plus: config.crm.qrPlus === true, choices: await qrp.serviceChoices(s), cards: await cards.listCards(s), cardForms: await cards.formChoices(s), cardOn: config.crm.qrCardPage === true, appUrl: config.appUrl, calendars: await sites.qrCalendarChoices(s), adding: ctx.req.query.add === '1', isPrint: false, stats: ctx.req.query.stats ? await sites.qrStats(s, { qr_id: ctx.req.query.stats }).catch(() => null) : null, pageScans: await A.qrElementScans(s, {}).catch(() => []) };
  vm.kpis = [{ label: 'QR codes', value: allCodes.length }, { label: 'Scans counted', value: vm.extra.codes.reduce((a, c) => a + Number(c.scans || 0), 0) }, { label: 'People who scanned', value: vm.extra.codes.reduce((a, c) => a + Number(c.unique_scans || 0), 0) }];
  return vm;
}, { cost: 'local' });

const checkMessage = (r) => (!r?.checked ? 'Nothing to check: add a redirect first.' : `Checked ${r.checked} redirect${r.checked === 1 ? '' : 's'}: ${r.ok} OK, ${r.checked - r.ok} with a problem.`);
registerTool('crm/url-redirects', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Each project is one website.' };
  const vm = { state: 'ok', view: 'crm-url-redirects', headStyle: 'crm', source: { name: 'RankHub CRM (own records) + GET checks of your site', fetchedAt: new Date().toISOString(), cost: 0 } };
  await run(ctx, vm, {
    'save-redirect': (b, s) => sites.saveRedirect(s, b),
    'delete-redirect': (b, s) => sites.deleteRedirect(s, b),
    'check': (b, s) => sites.checkRedirects(s, ctx.project.domain),
  }, new Set(['save-redirect', 'delete-redirect', 'check']),
  (action, result) => link(ctx, '/crm/url-redirects', action === 'check' ? { saved: 'check', checked: String(result?.checked ?? 0), ok: String(result?.ok ?? 0) } : { saved: '1' }),
  { check: checkMessage });
  const s = scopeOf(ctx); const q = ctx.req.query;
  const rows = await sites.listRedirects(s);
  if (q.export && ['apache', 'nginx', 'csv'].includes(q.export)) vm.exported = { format: q.export, text: sites.exportRules(rows, q.export) };
  if (!vm.flash && q.saved === 'check') vm.flash = checkMessage({ checked: Number(q.checked) || 0, ok: Number(q.ok) || 0 }); // BUG-069: after the redirect
  // BUG-069: all three exports have a button.
  vm.head = { title: 'Sites', tabs: sitesTabs(ctx, 'redirects'), actions: [{ label: 'Export .htaccess', href: link(ctx, '/crm/url-redirects', { export: 'apache' }) }, { label: 'Export nginx', href: link(ctx, '/crm/url-redirects', { export: 'nginx' }) }, { label: 'Export CSV', href: link(ctx, '/crm/url-redirects', { export: 'csv' }) }, { label: '+ Add redirect', href: link(ctx, '/crm/url-redirects', { add: '1' }), primary: true }] };
  vm.kpis = [{ label: 'Redirects', value: rows.length }, { label: 'Checked OK', value: rows.filter((r) => r.last_check_status === 'ok').length }, { label: 'Problems', value: rows.filter((r) => ['missing', 'mismatch', 'error'].includes(r.last_check_status)).length }];
  vm.extra = { rows, domain: ctx.project.domain, canManage: can(ctx.req.auth, 'admin'), adding: q.add === '1', exported: vm.exported || null };
  return vm;
}, { cost: 'local' });
