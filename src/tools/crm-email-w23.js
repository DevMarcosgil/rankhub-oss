// GHL parity W2.3 (migration 356). Pages, each reachable by page buttons and through run_tool / the API and MCP the same way:
//   crm/email-stats       one campaign's numbers: trend, per-link clicks, the contacts behind each number, tag openers and clickers
//   crm/email-trust       blocked recipient domains, sender verification and priority, per-type sending domains, topics, provider webhooks
//   crm/email-system      the wording of the system emails (password reset, verification, invitation, change code) and the block library
//   crm/email-reputation  sending reputation and rate-limit status, blocklist and header checks, Google Postmaster Tools (behind CRM_POSTMASTER)
// And two wrapped pages: crm/campaigns gets the saved blocks in the editor; crm/brand-boards gets "create a kit from a website address".
// Writes are owner/admin, except tagging people from the stats and saving your own From name, which any signed-in member with write access may do.
// Nothing here mails a customer: the only email sent is the sender-verification link, to the address the owner typed.
import { registerTool, getTool } from './registry.js';
import { can } from '../security.js';
import * as team from '../field/team.js';
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import * as w23 from '../crm/email-w23.js';
import * as dg from '../crm/email-diag-w23.js';
import * as R from '../crm/email-rules-w23.js';
import * as dt from '../crm/doc-templates.js'; // RX-w5-33: Proposal, Change order and PDF Signer emails with a button
import { campaignReport } from '../crm/campaign-run.js';
import { listCampaigns } from '../crm/messaging.js';
import { mailgunOn } from '../crm/email-providers.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const source = { name: 'RankHub CRM (own records)', cost: 0 };
const nav = (ctx, base, tabs, active, extra = {}) => tabs.map(([key, label]) => ({ label, href: link(ctx, base, { ...extra, ...(key === tabs[0][0] ? {} : { tab: key }) }), active: key === active }));
const asGet = (req) => new Proxy(req, { get: (t, k) => (k === 'method' ? 'GET' : Reflect.get(t, k, t)) });

// An API key can never be 'admin' by itself. A key minted by an owner or admin that carries the write scope may press these pages' admin buttons for them
// (the confirm rules of the API and MCP still apply); a member's key, or a read-only key, may not.
export const keyDelegated = (auth) => auth?.kind === 'api-key' && ['owner', 'admin'].includes(auth.user?.role) && Array.isArray(auth.scopes) && auth.scopes.includes('write');
const adminOk = (auth) => can(auth, 'admin') || keyDelegated(auth);
// actions: name -> handler. `level`: 'admin' (default), 'write' (any member who can write), per action name.
async function perform(ctx, actions, levels = {}) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  const need = levels[action] || 'admin';
  if (!(need === 'admin' ? adminOk(req.auth) : can(req.auth, need))) return { action, statusCode: 403, error: need === 'admin' ? 'Only an owner or admin can change this.' : 'Your role cannot change this.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; if (e instanceof SyntaxError) return { action, statusCode: 400, error: 'Invalid JSON' }; throw e; }
}
function finish(vm, done, back, labels) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = labels[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}

// ---------------------------------------------------------------- Email statistics
const STATS_DONE = { 'tag-from-stats': 'Tagged. The log below lists who was tagged.', 'save-tagging': 'Saved. New opens and clicks are tagged from now on.' };
registerTool('crm/email-stats', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const done = await perform(ctx, { 'tag-from-stats': (b, sc) => w23.tagFromStats(sc, b), 'save-tagging': (b, sc) => w23.saveTagging(sc, b) }, { 'tag-from-stats': 'write' });
  const all = await listCampaigns(s);
  const campaigns = all.filter((k) => k.channel === 'email').slice(0, 100).map((k) => ({ id: Number(k.id), name: k.name, status: k.status, run_status: k.run_status || '' }));
  const picked = /^\d+$/.test(String(q0.campaign || q0.campaign_id || '')) ? Number(q0.campaign || q0.campaign_id) : (campaigns[0]?.id || 0);
  const tab = ['links', 'contacts', 'tagging'].includes(q0.tab) ? q0.tab : 'overview';
  const money = await team.can(s, 'money.view');
  const extra = { tab, campaigns, campaign: picked, metrics: R.DRILL_METRICS, canTag: can(ctx.req.auth, 'write'), canManage: can(ctx.req.auth, 'admin'), money, attributionDays: R.ATTRIBUTION_DAYS };
  let report = null;
  if (picked && campaigns.some((k) => k.id === picked)) {
    try {
      report = await campaignReport(s, picked);
      extra.report = report;
      if (tab === 'overview') extra.trend = await w23.trendReport(s, picked, { money });
      if (tab === 'links') extra.links = await w23.linkReport(s, picked);
      if (tab === 'contacts') extra.drill = await w23.drillDown(s, { campaign_id: picked, metric: String(q0.metric || 'opened'), page: q0.page });
      if (tab === 'tagging') { extra.tagging = await w23.readTagging(s, picked); extra.tagLog = await w23.listTagLog(s, picked); }
    } catch (e) { if (!e.crm) throw e; extra.error = e.message; }
  }
  const vm = {
    state: 'ok', view: 'crm-email-stats',
    head: { title: 'Email statistics', tabs: nav(ctx, '/crm/email-stats', [['overview', 'Overview'], ['links', 'Links'], ['contacts', 'Contacts'], ['tagging', 'Tags']], tab, picked ? { campaign: String(picked) } : {}), actions: [{ label: 'Campaigns', href: link(ctx, '/crm/campaigns') }] },
    kpis: report ? [{ label: 'Delivered', value: report.delivered ?? 0 }, { label: 'Opened', value: `${report.opened}${report.open_rate != null ? ` (${report.open_rate}%)` : ''}` }, { label: 'Clicked', value: `${report.clickers}${report.click_rate != null ? ` (${report.click_rate}%)` : ''}` }, { label: 'Bounced', value: report.bounced }] : [],
    source, extra,
  };
  const back = done.action && !done.statusCode ? link(ctx, '/crm/email-stats', { campaign: String(q0.campaign_id || picked), tab: done.action === 'save-tagging' || done.action === 'tag-from-stats' ? 'tagging' : 'overview', saved: done.action }) : null;
  return finish(vm, done, back, STATS_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- Sender, blocked domains, topics, webhooks
const TRUST_DONE = {
  'add-blocked': 'Domain blocked. Nothing will be sent to it.', 'remove-blocked': 'Domain unblocked.',
  'request-verification': 'Confirmation email sent. Open the link in it to finish.', 'set-require-verified': 'Saved.', 'save-my-from': 'Your sender is saved.', 'save-campaign-from': 'Campaign sender saved.',
  'save-type-domain': 'Saved.', 'save-topic': 'Topic saved.', 'delete-topic': 'Topic deleted.', 'set-campaign-topic': 'Campaign topic saved.', 'save-webhook': 'Webhook saved. Paste the address into Mailgun.',
};
registerTool('crm/email-trust', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const done = await perform(ctx, {
    'add-blocked': (b, sc) => w23.addBlocked(sc, b), 'remove-blocked': (b, sc) => w23.removeBlocked(sc, b),
    'request-verification': (b, sc) => w23.requestSenderVerification(sc, b), 'set-require-verified': (b, sc) => w23.setRequireVerified(sc, b),
    'save-my-from': (b, sc) => w23.saveMySender(sc, b), 'save-campaign-from': (b, sc) => w23.saveCampaignSender(sc, b),
    'save-type-domain': (b, sc) => w23.saveTypeDomain(sc, b), 'save-topic': (b, sc) => w23.saveTopic(sc, b), 'delete-topic': (b, sc) => w23.deleteTopic(sc, b),
    'set-campaign-topic': (b, sc) => w23.setCampaignTopic(sc, b), 'save-webhook': (b, sc) => w23.saveWebhook(sc, b),
  }, { 'save-my-from': 'write' });
  const tab = ['sender', 'types', 'topics', 'webhooks'].includes(q0.tab) ? q0.tab : 'blocked';
  const extra = { tab, canManage: can(ctx.req.auth, 'admin'), canWrite: can(ctx.req.auth, 'write'), eventTypes: R.EMAIL_TYPES };
  if (tab === 'blocked') extra.blocked = await w23.listBlocked(s);
  if (tab === 'sender') {
    const settings = await q('SELECT sender_name, sender_email, require_verified_sender FROM crm_workspace_settings WHERE workspace_id=?', [s.workspaceId]);
    extra.verifications = await w23.listVerifications(s); extra.requireVerified = !!Number(settings[0]?.require_verified_sender);
    extra.workspaceSender = { name: settings[0]?.sender_name || '', email: settings[0]?.sender_email || '' };
    extra.mine = await w23.mySender(s); extra.precedence = R.SENDER_PRECEDENCE;
    extra.campaigns = (await listCampaigns(s)).filter((k) => k.channel === 'email').slice(0, 100).map((k) => ({ id: Number(k.id), name: k.name }));
  }
  if (tab === 'types') {
    extra.types = await w23.listTypeDomains(s);
    extra.domains = (await q("SELECT domain, status FROM crm_sending_domains WHERE workspace_id=? ORDER BY domain LIMIT 50", [s.workspaceId])).map((d) => ({ domain: d.domain, verified: d.status === 'verified' }));
  }
  if (tab === 'topics') {
    extra.topics = await w23.listTopics(s);
    extra.campaigns = (await q('SELECT id, name, topic_id FROM crm_campaigns WHERE workspace_id=? AND project_id=? AND channel=\'email\' ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId])).map((k) => ({ id: Number(k.id), name: k.name, topic_id: k.topic_id == null ? null : Number(k.topic_id) }));
  }
  if (tab === 'webhooks') { extra.providers = await w23.webhookSettings(s); extra.events = await w23.listProviderEvents(s); extra.mailgunOn = mailgunOn(); }
  const vm = {
    state: 'ok', view: 'crm-email-trust',
    head: { title: 'Sender and compliance', tabs: nav(ctx, '/crm/email-trust', [['blocked', 'Blocked domains'], ['sender', 'Sender'], ['types', 'Sending domains by type'], ['topics', 'Topics'], ['webhooks', 'Provider webhooks']], tab), actions: [{ label: 'Email delivery', href: link(ctx, '/crm/email-delivery') }, { label: 'Reputation', href: link(ctx, '/crm/email-reputation') }] },
    kpis: [], source, extra,
  };
  const back = done.action && !done.statusCode ? link(ctx, '/crm/email-trust', { tab: ['add-blocked', 'remove-blocked'].includes(done.action) ? 'blocked' : ['save-type-domain'].includes(done.action) ? 'types' : ['save-topic', 'delete-topic', 'set-campaign-topic'].includes(done.action) ? 'topics' : done.action === 'save-webhook' ? 'webhooks' : 'sender', saved: done.action }) : null;
  return finish(vm, done, back, TRUST_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- System emails and the block library
const SYSTEM_DONE = { 'save-system-email': 'Saved. The next system email uses this wording.', 'reset-system-email': 'Back to the standard wording.', 'save-doc-template': 'Saved. The next email of this kind uses this wording.', 'reset-doc-template': 'Back to the standard wording.', 'save-block': 'Saved to the block library.', 'use-block': 'Block added.', 'delete-block': 'Block removed from the library.' };
// RX-w5-33: the document emails are customer-facing wording: an owner or admin signed in, never an API key (stricter than the sign-in system emails above).
const signedInAdmin = (req) => { if (!can(req.auth, 'admin')) fail(403, 'Only an owner or admin signed in can change this. An API key cannot.'); };
registerTool('crm/email-system', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const req = ctx.req; const q0 = req.query;
  const isPreview = String(q0.read_action || q0.action || '') === 'preview';
  let preview = null; let previewError = '';
  if (isPreview) { try { preview = dt.DOC_TEMPLATES[String(q0.key || '')] ? dt.previewDocTemplate(q0) : dg.previewSystemEmail(q0); } catch (e) { if (!e.crm) throw e; previewError = e.message; } }
  const done = isPreview ? {} : await perform(ctx, {
    'save-system-email': (b, sc) => dg.saveSystemEmail(sc, b), 'reset-system-email': (b, sc) => dg.resetSystemEmail(sc, b),
    'save-doc-template': (b, sc) => { signedInAdmin(req); return dt.saveDocTemplate(sc, b); }, 'reset-doc-template': (b, sc) => { signedInAdmin(req); return dt.resetDocTemplate(sc, b); },
    'save-block': (b, sc) => dg.saveBlockToLibrary(sc, b), 'use-block': (b, sc) => dg.useSavedBlock(sc, b), 'delete-block': (b, sc) => dg.deleteSavedBlock(sc, b),
  });
  const tab = q0.tab === 'blocks' ? 'blocks' : q0.tab === 'documents' ? 'documents' : 'system';
  const extra = { tab, canManage: can(req.auth, 'admin'), preview, previewError, editKey: String(q0.key || '') };
  if (tab === 'system') extra.system = await dg.listSystemEmails(s);
  else if (tab === 'documents') extra.docs = await dt.listDocTemplates(s);
  else extra.blocks = await dg.listSavedBlocks(s);
  const vm = {
    state: 'ok', view: 'crm-email-system',
    head: { title: 'System emails and blocks', tabs: nav(ctx, '/crm/email-system', [['system', 'System emails'], ['documents', 'Document emails'], ['blocks', 'Block library']], tab), actions: [{ label: 'Brand boards', href: link(ctx, '/crm/brand-boards') }] },
    kpis: [], source, extra,
  };
  if (isPreview && previewError) { vm.statusCode = 400; vm.flash = vm.error = previewError; }
  const fromEditor = ['save-block', 'use-block'].includes(done.action) && (q0.campaign_id || q0.template_id); // back to the editor the person came from
  const back = done.action && !done.statusCode ? (fromEditor ? (q0.target === 'template' ? link(ctx, '/crm/campaigns', { tab: 'templates', template: String(q0.template_id), saved: done.action }) : link(ctx, '/crm/campaigns', { edit: String(q0.campaign_id), saved: done.action }))
    : link(ctx, '/crm/email-system', { tab: done.action.endsWith('block') ? 'blocks' : done.action.endsWith('doc-template') ? 'documents' : 'system', saved: done.action })) : null;
  return finish(vm, done, back, SYSTEM_DONE);
}, { cost: 'local', readActions: ['preview'] });

// ---------------------------------------------------------------- Reputation, diagnostics, Postmaster
const REP_DONE = { 'run-diagnostics': 'Checks done.', 'save-postmaster': 'Saved. Press Check now to read the numbers.', 'check-postmaster': 'Numbers updated.', 'disconnect-postmaster': 'Disconnected.' };
registerTool('crm/email-reputation', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const done = await perform(ctx, {
    'run-diagnostics': (b, sc) => dg.runDiagnostics(sc), 'save-postmaster': (b, sc) => dg.savePostmaster(sc, b),
    'check-postmaster': (b, sc) => dg.checkPostmaster(sc), 'disconnect-postmaster': (b, sc) => dg.disconnectPostmaster(sc),
  });
  const tab = ['checks', 'postmaster'].includes(q0.tab) ? q0.tab : 'status';
  const extra = { tab, canManage: can(ctx.req.auth, 'admin') };
  extra.rep = await dg.reputationStatus(s);
  if (tab === 'checks') extra.diag = (done.action === 'run-diagnostics' && done.result) || await dg.readDiagnostics(s);
  if (tab === 'postmaster') extra.pm = await dg.postmasterState(s);
  const vm = {
    state: 'ok', view: 'crm-email-reputation',
    head: { title: 'Sending reputation', tabs: nav(ctx, '/crm/email-reputation', [['status', 'Status'], ['checks', 'Blocklist and header checks'], ['postmaster', 'Google Postmaster']], tab), actions: [{ label: 'Deliverability', href: link(ctx, '/crm/email-health') }] },
    kpis: [{ label: 'Status', value: extra.rep.level === 'ok' ? 'Fine' : extra.rep.level === 'watch' ? 'Watch' : 'Needs action' }, { label: 'Bounce rate (7 days)', value: extra.rep.bounce.attempts ? `${extra.rep.bounce.rate}%` : 'none yet' }, { label: 'Slowed by receivers', value: extra.rep.throttled }, { label: 'Waiting for the daily limit', value: extra.rep.capped }],
    source: { name: 'RankHub send log and public DNS', cost: 0 }, extra,
  };
  const back = done.action && !done.statusCode ? link(ctx, '/crm/email-reputation', { tab: done.action === 'run-diagnostics' ? 'checks' : done.action.includes('postmaster') ? 'postmaster' : 'status', saved: done.action }) : null;
  return finish(vm, done, back, REP_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- crm/campaigns: saved blocks in the editor (GHL-291)
const prevCampaigns = getTool('crm/campaigns')?.handler;
if (prevCampaigns) {
  const KEY_OK = new Set(['save-campaign', 'snapshot', 'schedule-campaign', 'save-email-template']); // campaign API (GHL-307): the campaigns page's own buttons for a delegated key
  registerTool('crm/campaigns', async (ctx) => {
    if (ctx.req.method === 'POST' && ctx.req.auth?.kind === 'api-key' && KEY_OK.has(String(ctx.req.query.action || '')) && keyDelegated(ctx.req.auth)) {
      const req = ctx.req; ctx = { ...ctx, req: new Proxy(req, { get: (t, k) => (k === 'auth' ? { ...t.auth, kind: 'key-delegated' } : Reflect.get(t, k, t)) }) };
    }
    const vm = await prevCampaigns(ctx);
    if (vm?.state === 'ok' && ctx.project) { try { vm.extra.savedBlocks = await dg.listSavedBlocks(scopeOf(ctx)); } catch { vm.extra.savedBlocks = []; } }
    return vm;
  }, { cost: 'local' });
}

// ---------------------------------------------------------------- crm/brand-boards: a kit from a website address (GHL-320)
const prevBoards = getTool('crm/brand-boards')?.handler;
if (prevBoards) {
  registerTool('crm/brand-boards', async (ctx) => {
    if (ctx.req.method === 'POST' && String(ctx.req.query.action || '') === 'create-from-site' && ctx.project) {
      const done = await perform(ctx, { 'create-from-site': (b, sc) => dg.boardFromSite(sc, b) });
      const vm = await prevBoards({ ...ctx, req: asGet(ctx.req) });
      if (vm.state !== 'ok') return vm;
      return finish(vm, done, done.action && !done.statusCode ? link(ctx, '/crm/brand-boards', { edit: String(done.result.id), saved: 'create-from-site' }) : null, { 'create-from-site': 'Draft kit made from that page. Check it, then make it active.' });
    }
    return prevBoards(ctx);
  }, { cost: 'local' });
}
