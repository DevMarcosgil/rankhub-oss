// GHL parity W2.5 (migration 358). One page, /crm/channels, reachable by run_tool / the API and MCP the same way as its buttons:
//   Domains         buy a domain and move one in (behind CRM_REGISTRAR=namecheap), check where a domain points, link to Domains (TXT proof) and Email delivery (own SMTP, W2.2)
//   Number checks   check a phone on the first text, an email on the first email, caller name and risk on inbound calls (billed lookups behind CRM_NUMBER_LOOKUP)
//   Phone defaults  the workspace's (or its agency's) default phone preferences for every new number
//   Move numbers    a guided port-in to track, and move a number to another project or sub-account
//   A2P filing      file the A2P brand and campaign with Twilio (behind CRM_A2P_FILING)
// Every write is owner/admin. Nothing here spends money without a typed confirm, and every paid or filing call is off until its server flag and its
// provider connection exist. Callers shown to a login limited to "my contacts and deals only" are only the callers who are their own contacts.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { config } from '../config.js';
import { listDomains } from '../sites/domains.js';
import * as DW from '../sites/domains-w25.js';
import * as W from '../crm/phone/w25.js';
import * as BP from '../crm/phone/brand-profile.js'; // Batch T GHL-761
import * as BD from '../crm/phone/bundles.js'; // Batch T GHL-775
import { loaOn } from '../crm/phone/loa.js'; // Batch T GHL-773
import * as D from '../crm/phone/w25-defaults.js';
import * as P from '../crm/phone/store.js';
import { PREF_KEYS, DEFAULT_ROUTES, A2P_USE_CASES } from '../crm/phone/w25-rules.js';
import { hasCredentials } from '../crm/phone/provider.js';
import { contactOwnSql } from '../field/job-access.js';

const link = (ctx, extra = {}) => `/crm/channels?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const BASE_TABS = [['domains', 'Domains'], ['checks', 'Number checks'], ['defaults', 'Phone defaults'], ['numbers', 'Move numbers'], ['a2p', 'A2P filing']];
const DONE = {
  'search-domain': 'Price looked up.', 'buy-domain': 'Domain bought and added to Domains. Add the TXT record there to connect it.', 'quote-transfer': 'Price looked up.', 'start-transfer': 'Transfer started. Press Check status to follow it.',
  'refresh-transfer': 'Status updated.', 'cancel-transfer': 'Transfer dropped.', 'check-pointing': 'Checked.',
  'save-checks': 'Saved.', 'lookup-number': 'Lookup done.',
  'save-defaults': 'Defaults saved. New numbers start with them.', 'clear-defaults': 'Defaults cleared.', 'apply-defaults': 'Defaults pushed to the existing numbers.',
  'save-port': 'Port saved.', 'file-port': 'Marked as filed. Press Check status to follow it.', 'refresh-port': 'Status updated.', 'complete-port': 'Number added. Point its webhooks at the addresses shown.', 'cancel-port': 'Port cancelled.', 'move-number': 'Number moved.',
  'file-brand': 'Brand filed. Its status shows on the Registration tab of Phone.', 'file-campaign': 'Campaign filed. Its status shows on the Registration tab of Phone.',
  'save-brand-profile': 'Brand profile saved.', 'save-address': 'Address saved.', 'save-bundle': 'Bundle saved.', 'delete-address': 'Address deleted.', 'delete-bundle': 'Bundle deleted.',
};

registerTool('crm/channels', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const b = req.query; const s = scopeOf(ctx);
  const admin = can(req.auth, 'admin');
  const vm = { state: 'ok', view: 'crm-channels', headStyle: 'crm', source: { name: 'RankHub CRM (own records); Twilio and the registrar when connected', cost: 0 } };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'search-domain': () => DW.searchDomain(s, b), 'buy-domain': () => DW.purchaseDomain(s, b),
      'quote-transfer': () => DW.quoteTransfer(s, b), 'start-transfer': () => DW.startTransfer(s, b), 'refresh-transfer': () => DW.refreshTransfer(s, b), 'cancel-transfer': () => DW.cancelTransfer(s, b),
      'check-pointing': () => DW.checkPointing(s, b),
      'save-checks': () => D.saveChannelSettings(s, b), 'lookup-number': async () => { const r = await W.lookupNumber(s, b.number || b.e164, { force: ['1', 'true', 'on'].includes(String(b.refresh)) }); return r.row ? { ...W.publicLookup(r.row), fresh: r.fresh } : { skipped: r.skipped }; },
      'save-defaults': () => D.saveDefaults(s, b), 'clear-defaults': () => D.clearDefaults(s), 'apply-defaults': () => D.applyToExisting(s, b),
      'save-port': () => W.savePort(s, b), 'file-port': () => W.markPortFiled(s, b), 'refresh-port': () => W.refreshPort(s, b), 'complete-port': () => W.completePort(s, b), 'cancel-port': () => W.cancelPort(s, b), 'move-number': () => W.moveNumber(s, b),
      'file-brand': () => W.fileBrand(s, b), 'file-campaign': () => W.fileCampaign(s, b),
      'save-brand-profile': () => BP.saveBrandProfile(s, b), // Batch T GHL-761
      'save-address': () => BD.saveAddress(s, b), 'save-bundle': () => BD.saveBundle(s, b), 'delete-address': () => BD.removeAddress(s, b.address_id), 'delete-bundle': () => BD.removeBundle(s, b.bundle_id), // Batch T GHL-775
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (!admin) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can change this.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = vm.result?.skipped ? vm.result.skipped : DONE[action] || 'Done.';
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
    }
  }
  // A login that is not an owner or admin gets only the callers list (its own contacts', if it is limited to those).
  const TABS = [...BASE_TABS, ...(BD.bundlesOn() ? [['bundles', 'Regulatory bundles']] : [])]; // Batch T GHL-775 tab only while its flag is on
  const tab = admin && TABS.some(([k]) => k === b.tab) ? b.tab : (admin ? 'domains' : 'checks');
  const extra = { tab, canManage: admin, routeTwoFactor: !!config.crm?.phoneRouteTwoFactor, prefKeys: PREF_KEYS, routes: DEFAULT_ROUTES, useCases: A2P_USE_CASES, lookupOn: W.lookupOn(), filingOn: W.filingOn(), twilioOn: !!config.crm?.twilioEnabled, connected: await hasCredentials(s.workspaceId, s.projectId) };
  if (tab === 'domains') {
    const [registrar, domains, purchases, transfers] = await Promise.all([DW.registrarStatus(), listDomains(s), DW.listPurchases(s), DW.listTransfers(s)]);
    Object.assign(extra, { registrar, domains: domains.map((d) => ({ id: d.id, domain: d.domain, status: d.status, ssl_status: d.ssl_status, site_name: d.site_name || '', txt_name: d.txt_name, txt_value: d.txt_value, host_target: d.host_target, last_check_detail: d.last_check_detail || '' })), purchases, transfers, maxPerDay: DW.MAX_PURCHASES_PER_DAY });
  } else if (tab === 'checks') {
    extra.settings = admin ? await D.channelSettings(s.workspaceId) : null;
    const own = await contactOwnSql(s, 'c');
    extra.callers = await W.recentCallers(s, own);
  } else if (tab === 'defaults') {
    extra.defaults = await D.getDefaults(s);
  } else if (tab === 'numbers') {
    extra.ports = await W.listPorts(s);
    extra.loaOn = loaOn(); // Batch T GHL-773: each port row offers its letter of authorization PDF
    extra.numbers = (await P.listNumbers(s)).map((n) => ({ id: Number(n.id), display: n.display, label: n.label, status: n.status }));
    extra.targets = [
      ...(await q('SELECT p.id, p.name FROM projects p WHERE p.workspace_id=? AND p.id<>? ORDER BY p.name LIMIT 100', [s.workspaceId, s.projectId])).map((p) => ({ id: Number(p.id), name: p.name })),
      ...(await q('SELECT p.id, p.name, w.name AS workspace_name FROM projects p JOIN workspaces w ON w.id=p.workspace_id WHERE w.parent_workspace_id=? ORDER BY w.name, p.name LIMIT 200', [s.workspaceId])).map((p) => ({ id: Number(p.id), name: `${p.workspace_name}: ${p.name}`, sub: true })),
    ];
  } else if (tab === 'a2p') {
    extra.registrations = (await P.listRegistrations(s)).filter((r) => r.kind === 'a2p_brand' || r.kind === 'a2p_campaign');
    if (BP.brandProfileOn()) { const bp = await BP.readBrandProfile(s); extra.brandProfile = bp.profile; extra.brandReadiness = bp.readiness; extra.entityTypes = BP.ENTITY_TYPES; } // Batch T GHL-761
  } else if (tab === 'bundles') {
    extra.addresses = await BD.listAddresses(s);
    extra.bundles = await BD.listBundles(s);
    extra.bundleStatuses = BD.BUNDLE_STATUSES;
  }
  vm.kpis = tab === 'domains' ? [{ label: 'Registrar', value: extra.registrar.configured ? extra.registrar.adapter : 'not connected' }, { label: 'Domains', value: extra.domains.length }, { label: 'Transfers open', value: extra.transfers.filter((t) => ['submitted', 'pending'].includes(t.status)).length }] : [];
  vm.head = { title: 'Channel setup', tabs: admin ? TABS.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })) : [], actions: [{ label: 'Phone', href: `/crm/phone?project=${ctx.project.id}` }, { label: 'Email delivery', href: `/crm/email-delivery?project=${ctx.project.id}` }] };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
