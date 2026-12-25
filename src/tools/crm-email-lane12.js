// GHL parity lane 12 (2026-10-19), migrations 294-297. Loaded in the late pass of tools/index.js (after crm-email.js), so the
// wrapper around crm/campaigns sees the r13 handler. Pages:
//   crm/campaigns        + schedule / Smart Send / batches / A-B / pause / resume / cancel / resend to unopened / UTM / spintax /
//                          results / RSS campaigns / AI draft (wraps the r13 handler; its own actions are untouched)
//   crm/email-health     Email deliverability: bounce pause, sending domains + DNS check + warmup, bounces, suppression list, address checks
//   crm/brand-boards     Design kits and the brand voice
//   crm/countdown-timers Saved countdown timers (image and page script)
//   crm/affiliates       Affiliate Manager: dashboard, campaigns, affiliates, commissions, payouts, import
// Every write is owner/admin only. Nothing here sends mail: scheduling and RSS go through the same send gate as the Send button.
import { getTool, registerTool } from './registry.js';
import { can } from '../security.js';
import * as team from '../field/team.js';
import { q } from '../db.js';
import { listSmartLists } from '../crm/depth.js';
import { emailStatus } from '../crm/email-out.js';
import * as run from '../crm/campaign-run.js';
import * as health from '../crm/email-health.js';
import * as brand from '../crm/brand-boards.js';
import * as cd from '../crm/countdown.js';
import * as aff from '../crm/affiliates.js';
import * as AR from '../crm/affiliate-rules.js';
import { KIND_LABELS } from '../crm/countdown-rules.js';
import { templateFor, templateList } from '../crm/countdown-templates.js';
import { COLOR_KEYS, COLOR_LABELS } from '../crm/brand-boards.js';
import { WARMUP_PLANS } from '../crm/email-rules.js';
import { config } from '../config.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const source = { name: 'RankHub CRM (own records)', cost: 0 };
const asGet = (req) => new Proxy(req, { get: (t, k) => (k === 'method' ? 'GET' : Reflect.get(t, k, t)) });

// One POST action: { action, result } | { action, statusCode, error } | {} (GET, or an action this page does not own).
async function perform(ctx, actions, { open = new Set() } = {}) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (!open.has(action) && !can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; if (e instanceof SyntaxError) return { action, statusCode: 400, error: 'Invalid JSON' }; throw e; }
}
function finish(vm, done, back, labels) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = labels[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
const nav = (ctx, base, tabs, active) => tabs.map(([key, label]) => ({ label, href: link(ctx, base, key === tabs[0][0] ? {} : { tab: key }), active: key === active }));

// ---------------------------------------------------------------- Campaigns (wraps the r13 handler)
const RUN_DONE = {
  'save-campaign-options': 'Options saved. They apply when the audience is frozen and drafts are prepared.',
  'schedule-campaign': 'Campaign scheduled. Each email is checked again for consent, quiet hours, the bounce pause and the daily limit as it goes out.',
  'pause-campaign': 'Campaign paused. Emails already waiting hold until you resume.', 'resume-campaign': 'Campaign resumed.', 'cancel-campaign': 'Campaign cancelled. Nothing more will be sent.',
  'resend-unopened': 'A new draft campaign was made for the people who did not open it. Review it, freeze the audience and send.',
  'draft-email-copy': 'Draft ready below. Copy what you want into the email; nothing was saved or sent.',
  'save-rss': 'Feed campaign saved.', 'run-rss': 'Feed checked.', 'set-rss-status': 'Feed campaign updated.', 'delete-rss': 'Feed campaign deleted.',
};
const prevCampaigns = getTool('crm/campaigns')?.handler;
if (prevCampaigns) {
  registerTool('crm/campaigns', async (ctx) => {
    if (!ctx.project) return prevCampaigns(ctx);
    const q0 = ctx.req.query;
    const mine = {
      'save-campaign-options': (b, s) => run.saveCampaignOptions(s, b), 'schedule-campaign': (b, s) => run.scheduleCampaign(s, b),
      'pause-campaign': (b, s) => run.pauseCampaign(s, b), 'resume-campaign': (b, s) => run.resumeCampaign(s, b), 'cancel-campaign': (b, s) => run.cancelCampaign(s, b),
      'resend-unopened': (b, s) => run.resendUnopened(s, b), 'draft-email-copy': (b, s) => run.draftEmailCopy(s, b),
      'save-rss': (b, s) => run.saveRss(s, b), 'run-rss': (b, s) => run.runRss(s, b.rss_id), 'set-rss-status': (b, s) => run.setRssStatus(s, b), 'delete-rss': (b, s) => run.deleteRss(s, b),
    };
    const isMine = ctx.req.method === 'POST' && mine[String(q0.action || '')];
    const done = isMine ? await perform(ctx, mine) : {};
    const vm = await prevCampaigns(isMine ? { ...ctx, req: asGet(ctx.req) } : ctx);
    if (vm.state !== 'ok') return vm;
    const s = scopeOf(ctx); const x = vm.extra;
    const tab = ['stats', 'rss'].includes(q0.tab) ? q0.tab : x.tab;
    x.lane12 = true; x.tab = tab;
    vm.head.tabs = [...vm.head.tabs.map((t) => ({ ...t, active: t.active && !['stats', 'rss'].includes(tab) })),
      { label: 'Results', href: link(ctx, '/crm/campaigns', { tab: 'stats' }), active: tab === 'stats' }, { label: 'RSS campaigns', href: link(ctx, '/crm/campaigns', { tab: 'rss' }), active: tab === 'rss' }];
    x.timers = (await cd.listTimers(s)).map((t) => ({ id: t.id, name: t.name }));
    if (done.action === 'draft-email-copy' && done.result) x.aiDraft = done.result;
    if (tab === 'stats') x.statistics = await run.statistics(s);
    if (tab === 'rss') { x.rss = await run.listRss(s); x.lists = x.lists || await listSmartLists(s); }
    if (x.preview) {
      const k = x.preview.campaign;
      x.runInfo = { report: await run.campaignReport(s, k.id), utm: (() => { try { return k.utm_json ? JSON.parse(k.utm_json) : {}; } catch { return {}; } })(), spintax: !!Number(k.spintax), run_status: k.run_status || '' };
      if (k.status === 'snapshotted' && !k.run_status && k.channel === 'email' && x.canManage) { try { x.runInfo.smart = await run.smartSendPlan(s, k.id); } catch { x.runInfo.smart = null; } }
    }
    vm.extra = x;
    const back = done.action && ['schedule-campaign', 'pause-campaign', 'resume-campaign', 'cancel-campaign', 'save-campaign-options'].includes(done.action) && q0.campaign_id ? link(ctx, '/crm/campaigns', { preview: String(q0.campaign_id), saved: done.action })
      : done.action === 'resend-unopened' && done.result?.id ? link(ctx, '/crm/campaigns', { edit: String(done.result.id), saved: done.action })
      : ['save-rss', 'run-rss', 'set-rss-status', 'delete-rss'].includes(done.action) ? link(ctx, '/crm/campaigns', { tab: 'rss', saved: done.action }) : null;
    return finish(vm, done, back, RUN_DONE);
  }, { cost: 'local' });
}

// ---------------------------------------------------------------- Email deliverability
const HEALTH_DONE = {
  'save-health-settings': 'Saved.', 'clear-pause': 'The sending pause was cleared. Bounces keep being counted, so another pause can follow.',
  'save-domain': 'Domain saved. Add the records below at your DNS host, then press Check.', 'verify-domain': 'DNS checked.', 'start-warmup': 'Warmup started. The daily limit follows the ramp below.', 'stop-warmup': 'Warmup stopped.', 'delete-domain': 'Domain removed.',
  'add-suppression': 'Added. This address will not be mailed.', 'record-complaint': 'Complaint recorded. The address will not be mailed.', 'validate-contacts': 'Addresses checked.',
};
registerTool('crm/email-health', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const done = await perform(ctx, {
    'save-health-settings': (b, s) => health.saveHealthSettings(s, b), 'clear-pause': (b, s) => health.clearPause(s),
    'save-domain': (b, s) => health.saveDomain(s, b), 'verify-domain': (b, s) => health.verifyDomain(s, b.domain_id),
    'start-warmup': (b, s) => health.startWarmup(s, b), 'stop-warmup': (b, s) => health.stopWarmup(s, b), 'delete-domain': (b, s) => health.deleteDomain(s, b),
    'add-suppression': (b, s) => health.addSuppression(s, b), 'record-complaint': (b, s) => health.recordComplaint(s, b),
    'validate-contacts': (b, s) => health.validateContacts(s, b),
  });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const tab = ['domains', 'bounces', 'suppression', 'check'].includes(q0.tab) ? q0.tab : 'overview';
  const d = await health.deliverability(s);
  const email = await emailStatus(ctx.workspace.id);
  const extra = { tab, d, email: { on: email.on, reason: email.reason }, canManage: can(ctx.req.auth, 'admin'), plans: Object.keys(WARMUP_PLANS), appHost: health.appHost() };
  if (tab === 'bounces') extra.bounces = await health.listBounces(s);
  if (tab === 'suppression') extra.suppressed = await health.listSuppressed(s);
  if (tab === 'check') { extra.validation = await health.validationSummary(s); extra.results = await health.listValidations(s, { result: String(q0.result || '') }); extra.result = String(q0.result || ''); }
  const vm = {
    state: 'ok', view: 'crm-email-health',
    head: { title: 'Email deliverability', tabs: nav(ctx, '/crm/email-health', [['overview', 'Overview'], ['domains', 'Sending domains'], ['bounces', 'Bounces'], ['suppression', 'Do not email'], ['check', 'Check addresses']], tab), actions: [{ label: 'Email settings', href: `/crm/email-settings?project=${ctx.project.id}` }] },
    kpis: [{ label: 'Bounce rate (7 days)', value: d.stats.attempts >= 1 ? `${d.stats.rate}%` : 'none yet', sub: `${d.stats.hard} of ${d.stats.attempts} sends` }, { label: 'Sending', value: d.paused ? 'Paused' : email.on ? 'On' : 'Off' }, { label: 'Sending domains', value: d.domains.length }],
    source: { name: 'RankHub send log + public DNS', cost: 0 }, extra,
  };
  const r = done.result || {};
  return finish(vm, done, done.action ? link(ctx, '/crm/email-health', { tab: ['save-domain', 'verify-domain', 'start-warmup', 'stop-warmup', 'delete-domain'].includes(done.action) ? 'domains' : ['add-suppression'].includes(done.action) ? 'suppression' : ['record-complaint'].includes(done.action) ? 'bounces' : done.action === 'validate-contacts' ? 'check' : 'overview', saved: done.action, ...(r.id && done.action === 'save-domain' ? { domain: String(r.id) } : {}) }) : null, HEALTH_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- Brand boards
const BRAND_DONE = { 'build-voice': 'Brand voice built from your sample.', 'save-board': 'Design kit saved.', 'set-default-board': 'This kit now styles your emails.', 'set-board-status': 'Status updated.', 'delete-board': 'Design kit deleted.', 'save-voice': 'Brand voice saved.' };
registerTool('crm/brand-boards', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const done = await perform(ctx, {
    'save-board': (b, s) => brand.saveBoard(s, b), 'set-default-board': (b, s) => brand.setDefaultBoard(s, b), 'set-board-status': (b, s) => brand.setBoardStatus(s, b),
    'delete-board': (b, s) => brand.deleteBoard(s, b), 'save-voice': (b, s) => brand.saveVoice(s, b), 'build-voice': (b, s) => brand.buildVoice(s, b),
  });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const tab = q0.tab === 'voice' ? 'voice' : 'kits';
  const boards = await brand.listBoards(s);
  const editing = /^\d+$/.test(String(q0.edit || '')) ? boards.find((b) => b.id === Number(q0.edit)) || null : null;
  const vm = {
    state: 'ok', view: 'crm-brand-boards',
    head: { title: 'Brand Boards', tabs: nav(ctx, '/crm/brand-boards', [['kits', 'Design kits'], ['voice', 'Brand voice']], tab), actions: tab === 'kits' ? [{ label: '+ Add design kit', href: link(ctx, '/crm/brand-boards', { add: '1' }), primary: true }] : [] },
    kpis: [{ label: 'Design kits', value: boards.filter((b) => b.status !== 'archived').length }, { label: 'Used for emails', value: boards.find((b) => b.isDefault)?.title || 'none' }],
    source, extra: { tab, boards, editing, adding: q0.add === '1', voice: await brand.readVoice(s), canManage: can(ctx.req.auth, 'admin'), colorKeys: COLOR_KEYS, colorLabels: COLOR_LABELS },
  };
  return finish(vm, done, done.action ? link(ctx, '/crm/brand-boards', { ...(['save-voice', 'build-voice'].includes(done.action) ? { tab: 'voice' } : {}), saved: done.action }) : null, BRAND_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- Countdown timers
const CD_DONE = { 'save-timer': 'Timer saved.', 'archive-timer': 'Timer updated.' };
registerTool('crm/countdown-timers', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const done = await perform(ctx, { 'save-timer': (b, s) => cd.saveTimer(s, b), 'archive-timer': (b, s) => cd.archiveTimer(s, b) });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const showArchived = q0.tab === 'archived';
  const timers = await cd.listTimers(s, { archived: showArchived });
  const editing = /^\d+$/.test(String(q0.edit || '')) ? timers.find((t) => t.id === Number(q0.edit)) || null : null;
  const vm = {
    state: 'ok', view: 'crm-countdown',
    head: { title: 'Countdown Timers', tabs: nav(ctx, '/crm/countdown-timers', [['active', 'Timers'], ['archived', 'Archived']], showArchived ? 'archived' : 'active'), actions: [{ label: '+ New timer', href: link(ctx, '/crm/countdown-timers', { add: '1' }), primary: true }] },
    kpis: [{ label: showArchived ? 'Archived' : 'Timers', value: timers.length }], source,
    extra: { timers, editing, adding: q0.add === '1', prefill: q0.add === '1' && !editing ? templateFor(q0.template) : null, templates: templateList(), showArchived, canManage: can(ctx.req.auth, 'admin'), kindLabels: KIND_LABELS, appUrl: config.appUrl },
    tables: [{ title: 'Timers', columns: [{ key: 'name', label: 'Name' }, { key: 'type', label: 'Type' }, { key: 'ends', label: 'End date / duration' }, { key: 'created', label: 'Created on' }], rows: timers.map((t) => ({ name: t.name, type: KIND_LABELS[t.kind], ends: t.kind === 'fixed' ? t.ends_at : t.kind === 'duration' ? `${t.duration_min} min` : `${t.recur_unit === 'week' ? 'weekly' : 'daily'} ${t.recur_time}`, created: t.created_at ? new Date(t.created_at).toISOString() : '' })), rowActions: false }],
  };
  return finish(vm, done, done.action ? link(ctx, '/crm/countdown-timers', { saved: done.action }) : null, CD_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- Affiliate Manager
const AFF_DONE = {
  'save-aff-campaign': 'Campaign saved. Changes apply to commissions earned from now on.', 'set-aff-campaign-status': 'Campaign updated.',
  'add-affiliate': 'Affiliate added. The private portal link is shown once, below.', 'set-affiliate-status': 'Affiliate updated.', 'update-affiliate': 'Saved.', 'portal-link': 'New portal link made. The old one stopped working. Copy it now: it is shown once.',
  'set-enrollment': 'Campaign membership updated.', 'create-link': 'Tracked link made.', 'delete-link': 'Link removed.', 'record-lead': 'Lead attributed to the affiliate.',
  'decide-commissions': 'Commissions updated.', 'bulk-commissions': 'Commissions updated. Paid ones never move.', 'delete-commissions': 'Commissions deleted. Paid ones are kept.', 'record-payout': 'Payout recorded. Nothing was sent: pay the affiliate yourself, then record it here.', 'undo-payout': 'Payout removed. Those commissions are approved again.',
  'import-affiliates': 'Import finished.',
  'set-enrollment-rate': 'Rate for this affiliate saved. It applies to commissions earned from now on.', 'move-enrollment': 'Affiliate moved. Earlier commissions stay where they were earned.',
  'move-referral': 'Customer moved to the other affiliate. Commissions already earned stay with the affiliate who earned them.', 'record-sale': 'Sale recorded. The commission is pending approval.',
  'save-aff-settings': 'Payout settings saved.',
  // Batch P
  'save-product-rate': 'Product rate saved. It applies to payments recorded from now on.', 'delete-product-rate': 'Product rate removed.',
  'save-product-override': 'Affiliate product rate saved.', 'delete-product-override': 'Affiliate product rate removed.',
  'set-tier-rate': 'Tier rate for this affiliate saved.', 'set-affiliate-parent': 'Parent affiliate saved.',
  'stop-referral': 'Referral updated. Commissions already earned stay as they are.', 'move-all-referrals': 'Customers moved. The result below says who was skipped and why.',
  'save-campaign-media': 'Media added to the campaign.', 'delete-campaign-media': 'Media removed.',
};
registerTool('crm/affiliates', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s0 = scopeOf(ctx);
  if (!(await team.can(s0, 'money.view'))) return team.denied('money.view', 'Affiliate Manager');
  const done = await perform(ctx, {
    'save-aff-campaign': (b, s) => aff.saveCampaign(s, b), 'set-aff-campaign-status': (b, s) => aff.setCampaignStatus(s, b),
    'add-affiliate': (b, s) => aff.addAffiliate(s, b), 'set-affiliate-status': (b, s) => aff.setAffiliateStatus(s, b), 'update-affiliate': (b, s) => aff.updateAffiliate(s, b), 'portal-link': (b, s) => aff.portalLink(s, b),
    'set-enrollment': (b, s) => aff.setEnrollment(s, b), 'create-link': (b, s) => aff.createLink(s, b), 'delete-link': (b, s) => aff.deleteLink(s, b), 'record-lead': (b, s) => aff.recordLead(s, b),
    'decide-commissions': (b, s) => aff.decideCommissions(s, b), 'delete-commissions': (b, s) => aff.deleteCommissions(s, b),
    'bulk-commissions': (b, s) => (b.bulk === 'delete' ? aff.deleteCommissions(s, b) : aff.decideCommissions(s, { ...b, status: { approve: 'approved', deny: 'denied', pending: 'pending' }[b.bulk] })),
    'record-payout': (b, s) => aff.recordPayout(s, b), 'undo-payout': (b, s) => aff.undoPayout(s, b),
    'import-affiliates': (b, s) => aff.importCsv(s, { kind: b.kind, csv: b.csv }),
    'set-enrollment-rate': (b, s) => aff.setEnrollmentRate(s, b), 'move-enrollment': (b, s) => aff.moveEnrollment(s, b), 'move-referral': (b, s) => aff.moveReferral(s, b),
    'record-sale': (b, s) => aff.recordSale(s, b), 'save-aff-settings': (b, s) => aff.saveSettings(s, b),
    // Batch P actions. Each backing function refuses with its own flag off.
    'save-product-rate': (b, s) => aff.saveProductRate(s, b), 'delete-product-rate': (b, s) => aff.deleteProductRate(s, b.rate_id),
    'save-product-override': (b, s) => aff.saveProductOverride(s, b), 'delete-product-override': (b, s) => aff.deleteProductOverride(s, b.override_id),
    'set-tier-rate': (b, s) => aff.setEnrollmentTierRate(s, b), 'set-affiliate-parent': (b, s) => aff.setAffiliateParent(s, b),
    'stop-referral': (b, s) => aff.stopReferral(s, b), 'move-all-referrals': (b, s) => aff.moveAllReferrals(s, b),
    'save-campaign-media': (b, s) => aff.saveCampaignMedia(s, b), 'delete-campaign-media': (b, s) => aff.deleteCampaignMedia(s, b.media_id),
  });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const w85 = aff.w85On();
  const tab = ['campaigns', 'affiliates', 'commissions', 'import'].concat(w85 ? ['settings'] : []).includes(q0.tab) ? q0.tab : 'dashboard';
  const extra = { tab, w85, saleKey: aff.issueSaleKey(s), settings: w85 ? await aff.getSettings(s0) : null, canManage: can(ctx.req.auth, 'admin'), money: AR.money, statuses: AR.COMMISSION_STATUSES, methods: AR.PAYOUT_METHODS, netTerms: AR.NET_TERMS, appUrl: config.appUrl, secret: (done.result && (done.result.portal_token || null)) ? { url: done.result.portal_url, code: done.result.code || null } : null };
  const campaigns = await aff.listCampaigns(s);
  extra.campaigns = campaigns;
  extra.dash = await aff.dashboard(s, { days: q0.days });
  // Batch P: which affiliate extras the views show, each behind its own flag.
  extra.affFlags = { productRates: !!config.crm.affiliateProductRates, tiers: !!config.crm.affiliateTiers, referralAdmin: !!config.crm.affiliateReferralAdmin, media: !!config.crm.affiliateMedia, taxForms: !!config.crm.affiliateTaxForms, outsideSite: !!config.crm.affiliateOutsideSite, moveOptions: !!config.crm.affiliateMoveOptions };
  if (tab === 'campaigns' && /^\d+$/.test(String(q0.edit || ''))) extra.editCampaign = campaigns.find((c) => c.id === Number(q0.edit)) || null;
  if (tab === 'campaigns') {
    extra.products = await q('SELECT p.id, p.name, pr.id AS price_id, pr.label AS price_label FROM crm_products p LEFT JOIN crm_prices pr ON pr.product_id=p.id AND pr.workspace_id=p.workspace_id AND pr.archived_at IS NULL WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL ORDER BY p.name, pr.id LIMIT 400', [s.workspaceId, s.projectId]);
    if (extra.editCampaign) {
      if (extra.affFlags.productRates) extra.productRates = await aff.listProductRates(s, extra.editCampaign.id);
      if (extra.affFlags.media) extra.campaignMedia = await aff.listCampaignMedia(s, extra.editCampaign.id);
      if (extra.affFlags.outsideSite) extra.outsideScript = aff.outsideScriptFor(s, extra.editCampaign.id);
    }
  }
  if (tab === 'affiliates') {
    extra.affiliates = await aff.listAffiliates(s);
    if (extra.affFlags.productRates) extra.products = await q('SELECT p.id, p.name, pr.id AS price_id, pr.label AS price_label FROM crm_products p LEFT JOIN crm_prices pr ON pr.product_id=p.id AND pr.workspace_id=p.workspace_id AND pr.archived_at IS NULL WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL ORDER BY p.name, pr.id LIMIT 400', [s.workspaceId, s.projectId]);
    extra.contacts = await q('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY name LIMIT 300', [s.workspaceId, s.projectId]);
    if (/^\d+$/.test(String(q0.affiliate || ''))) { try { extra.detail = await aff.readAffiliate(s, q0.affiliate); } catch (e) { if (!e.crm) throw e; } }
    // Batch P: this affiliate's per-product overrides, one list per campaign they are in.
    if (extra.detail && extra.affFlags.productRates) {
      extra.overrides = {};
      for (const e of extra.detail.enrollments) extra.overrides[e.campaign_id] = await aff.listProductOverrides(s, e.campaign_id, extra.detail.affiliate.id);
    }
  }
  if (tab === 'commissions') { extra.status = AR.COMMISSION_STATUSES.includes(q0.status) ? q0.status : ''; extra.commissions = await aff.listCommissions(s, { status: extra.status, affiliate_id: q0.affiliate_id }); }
  const d = extra.dash;
  const vm = {
    state: 'ok', view: 'crm-affiliates',
    head: { title: 'Affiliate Manager', tabs: nav(ctx, '/crm/affiliates', [['dashboard', 'Dashboard'], ['campaigns', 'Campaigns'], ['affiliates', 'Affiliates'], ['commissions', 'Commissions'], ['import', 'Import']].concat(w85 ? [['settings', 'Payout settings']] : []), tab), actions: [] },
    kpis: [{ label: 'Affiliates', value: d.active_affiliates, sub: `${d.affiliates} in all` }, { label: 'Clicks', value: d.clicks }, { label: `Leads (${d.days} days)`, value: d.leads }, { label: 'Owed (approved)', value: AR.money(d.approved_cents) }, { label: 'Paid out', value: AR.money(d.paid_cents) }],
    source, extra,
  };
  const r = done.result || {};
  const keepAff = q0.affiliate_id || q0.affiliate || r.id;
  const back = !done.action ? null
    : ['save-aff-campaign', 'set-aff-campaign-status'].includes(done.action) ? link(ctx, '/crm/affiliates', { tab: 'campaigns', saved: done.action })
      : ['decide-commissions', 'delete-commissions', 'bulk-commissions'].includes(done.action) ? link(ctx, '/crm/affiliates', { tab: 'commissions', saved: done.action })
        : done.action === 'save-aff-settings' ? link(ctx, '/crm/affiliates', { tab: 'settings', saved: done.action })
        : done.action === 'import-affiliates' ? link(ctx, '/crm/affiliates', { tab: 'import', saved: done.action })
          : done.action === 'add-affiliate' || done.action === 'portal-link' ? null
            : link(ctx, '/crm/affiliates', { tab: 'affiliates', ...(keepAff && done.action !== 'add-affiliate' ? { affiliate: String(q0.affiliate_id || q0.affiliate || '') } : {}), saved: done.action });
  const out = finish(vm, done, back, AFF_DONE);
  if (done.action === 'import-affiliates' && done.result) { out.extra.importResult = done.result; out.redirect = undefined; }
  return out;
}, { cost: 'local' });
