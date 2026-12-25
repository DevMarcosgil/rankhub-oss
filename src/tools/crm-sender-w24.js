// GHL parity W2.4 (migration 357): sender setup on /crm/sender-setup.
//   dns   create the sending-domain records (SPF, DKIM, DMARC, link tracking) at the DNS host instead of copying them by hand (GHL-132).
//         Cloudflare only, the workspace's own API token (sealed), behind CRM_DNS_AUTOSETUP=1 (default off). RankHub only adds records that
//         are missing; it never edits or deletes one that exists.
//   sms   the opt-out line and sender name added to texts (D-A1-104).
// Owner and admin only for every change.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as S from '../crm/sender-w24.js';
import { listDomains } from '../crm/email-health.js';
import { composeSms } from '../crm/sender-w24.js';

const link = (ctx, extra = {}) => `/crm/sender-setup?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const TABS = [['dns', 'Domain DNS records'], ['sms', 'Text opt-out line']];
const DONE = { 'save-dns': 'DNS host connected.', 'remove-dns': 'DNS host disconnected.', 'push-dns': 'Records checked and created where they were missing.', 'save-sms': 'Saved.' };

registerTool('crm/sender-setup', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const s = scopeOf(ctx); const q0 = req.query;
  let done = {};
  if (req.method === 'POST') {
    const action = String(q0.action || '');
    const actions = { 'save-dns': (b, sc) => S.saveDnsConnection(sc, b), 'remove-dns': (b, sc) => S.removeDnsConnection(sc), 'push-dns': (b, sc) => S.pushDomainRecords(sc, b), 'save-sms': (b, sc) => S.saveSmsSettings(sc, b) };
    if (!actions[action]) done = { statusCode: 400, error: 'Unknown action' };
    else if (!can(req.auth, 'admin')) done = { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
    else { try { done = { action, result: await actions[action](q0, s) }; } catch (e) { if (e.crm) done = { action, statusCode: e.statusCode, error: e.message }; else throw e; } }
  }
  const tab = q0.tab === 'sms' ? 'sms' : 'dns';
  const extra = { tab, canManage: can(req.auth, 'admin') };
  if (tab === 'dns') { extra.dns = await S.dnsStatus(s); extra.domains = (await listDomains(s)).map((d) => ({ id: d.id, domain: d.domain, status: d.status, records: d.records })); }
  else { extra.sms = await S.smsSettings(s.workspaceId); extra.preview = composeSms('Hi Sam, your estimate is ready.', extra.sms.enabled ? extra.sms : { enabled: 1, ...extra.sms }, { first: true }); }
  const vm = {
    state: 'ok', view: 'crm-sender-w24',
    head: { title: 'Sender setup', tabs: TABS.map(([k, l]) => ({ label: l, href: link(ctx, k === 'dns' ? {} : { tab: k }), active: k === tab })), actions: [{ label: 'Deliverability', href: `/crm/email-health?project=${ctx.project.id}` }] },
    kpis: [{ label: 'DNS auto-setup', value: S.dnsOn() ? 'on' : 'off' }, { label: 'Text opt-out line', value: extra.sms ? (Number(extra.sms.enabled) ? 'on' : 'off') : '' }].filter((k) => k.value !== ''),
    source: { name: 'RankHub CRM (own records)', cost: 0 }, extra,
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action]; if (done.action !== 'push-dns') vm.redirect = link(ctx, { ...(done.action === 'save-sms' ? { tab: 'sms' } : {}), saved: done.action }); }
  return vm;
}, { cost: 'local' });
