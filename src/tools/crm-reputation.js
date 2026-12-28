// Reputation app (GHL lane batch B7), laid out like GoHighLevel with our own words: Overview | Requests | Reviews |
// Widgets | Settings, with Listings pointing at RankHub's existing Local > Listing Management (NAP audit) instead of a
// second listings tool. Requests are drafted, never sent; reply drafts are never posted.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import { workspaceDisplay } from '../launch/feature-panel.js';
import * as rep from '../crm/reputation.js';
import * as vel from '../crm/review-velocity.js'; // G-07: review velocity engine (flag CRM_REVIEW_VELOCITY)
import * as crm from '../crm/store.js';
import { listSmartLists, queryContacts, readSmartList } from '../crm/depth.js';
import * as rai from '../crm/review-ai.js'; // wave 2 lane 18: AI summaries, agents, drip, listings plan, testimonials
import { TONES } from '../crm/review-ai-rules.js';
import { WIDGET_LAYOUTS } from '../crm/reputation-rules.js';
import { emailStatus } from '../crm/email-out.js'; // field quick wins: the Settings note reads the real switch

const OWNER = new Set(['save-settings', 'approve-reply', 'import', 'sync-facebook', 'mark-spam', 'ai-summarize', 'save-agent', 'draft-reply', 'save-listing-settings', 'save-collector', 'set-testimonial', 'test-request', 'create-review-qr', 'save-review-widget', 'file-dispute', 'set-dispute', 'post-fb-reply', 'velocity-run', 'save-velocity']); // r11-crm BQ-12: sync is owner/admin; Batch S adds its owner actions
const DONE = { 'plan': 'Requests planned. Each one is drafted in the contact\'s conversation when due; nothing is sent.', 'cancel': 'Request cancelled.', 'add-review': 'Review saved.', 'import': 'Import finished.', 'save-reply': 'Reply draft saved.', 'approve-reply': 'Reply approved for copying. It was not posted anywhere.', 'visibility': 'Widget visibility saved.', 'mark-spam': 'Spam flag saved.', 'handle': 'Review marked as handled.', 'save-settings': 'Settings saved.', 'sync-facebook': 'Facebook synced. Nothing was posted.', 'ai-summarize': 'Summary written.', 'save-agent': 'Agent saved.', 'draft-reply': 'Draft written. It is not approved or posted; review it in Reviews.', 'save-listing-settings': 'Listings plan saved.', 'save-collector': 'Collector saved.', 'set-testimonial': 'Testimonial updated.', 'test-request': 'Test request planned for your own contact. It drafts through the usual gates; nothing is sent past a closed gate.', 'create-review-qr': 'Review QR code created. Scans are counted on the link.', 'save-review-widget': 'Review widget saved.', 'file-dispute': 'Dispute recorded. File the report with Google from the link shown; the status is tracked here.', 'set-dispute': 'Dispute status saved.', 'post-fb-reply': 'Reply posted to the Facebook recommendation.', 'velocity-run': 'Velocity pass done. Asks were planned only — each one drafts through the usual gates; nothing was sent.', 'save-velocity': 'Review velocity settings saved.' };
const TABS = [['overview', 'Overview'], ['setup', 'Setup'], ['requests', 'Requests'], ['reviews', 'Reviews'], ['widgets', 'Widgets'], ['ai', 'AI'], ['testimonials', 'Video testimonials'], ['listing-plan', 'Listings plan'], ['settings', 'Settings']];
const link = (ctx, extra = {}) => `/crm/reputation?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;

registerTool('crm/reputation', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Reputation belongs to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const display = await workspaceDisplay(s.workspaceId);
  const tabList = TABS.filter(([k]) => k !== 'setup' || display.reviewWizard); // GHL-342: Setup only with its flag on
  const tab = tabList.some(([k]) => k === b.tab) ? b.tab : 'overview';
  const vm = { state: 'ok', view: 'crm-reputation', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'plan': async () => {
        let ids = b.contact_ids ?? b.contact_id;
        if (!ids && b.list_id) ids = (await queryContacts(s, (await readSmartList(s, b.list_id)).filters, { limit: 500 })).items.map((c) => c.id);
        return rep.planRequests(s, { contact_ids: ids, channel: b.channel, kind: b.kind });
      },
      'cancel': () => rep.cancelRequest(s, b), 'add-review': () => rep.addReview(s, b), 'import': () => rep.importReviews(s, b),
      'save-reply': () => rep.saveReply(s, { review_id: b.review_id, reply_draft: b.reply_draft }),
      'approve-reply': () => rep.saveReply(s, { review_id: b.review_id, reply_draft: b.reply_draft, approve: '1' }),
      'visibility': () => rep.setWidgetVisibility(s, b), 'mark-spam': () => rep.setSpam(s, b), 'handle': () => rep.handleReview(s, b), 'save-settings': () => rep.saveSettings(s, b),
      'ai-summarize': () => rai.summarize(s), 'save-agent': () => rai.saveAgent(s, b), 'draft-reply': () => rai.draftReply(s, b),
      'save-listing-settings': () => rai.saveListingSettings(s, b), 'save-collector': () => rai.saveCollector(s, b), 'set-testimonial': () => rai.setTestimonialStatus(s, b),
      'sync-facebook': () => rep.syncFacebook(s), // r11-crm BQ-12: explicit, free Graph read of the connected Page
      // Batch S: wizard test request (GHL-342), invite goal lives in save-settings (GHL-355), review QR (GHL-344),
      // extra widgets (GHL-345), disputes (D-A5-061) and posting an approved Facebook reply (D-A5-062; publish-class,
      // owner-only above and the service refuses anything not approved first).
      'test-request': () => rep.planTestRequest(s, ctx.user),
      'create-review-qr': () => rep.createReviewQr(s, b),
      'save-review-widget': () => rep.saveReviewWidget(s, b),
      'file-dispute': () => rep.fileDispute(s, b),
      'set-dispute': () => rep.setDisputeStatus(s, b),
      'post-fb-reply': () => rep.postFacebookReply(s, b),
      // G-07: run the velocity pass now (auto-ask planning + threshold alert check) and save its settings.
      // Both refuse while CRM_REVIEW_VELOCITY is off; the pass plans asks only, it never sends.
      'velocity-run': () => vel.runVelocityPass(s),
      'save-velocity': () => vel.saveVelocitySettings(s, b),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try { vm.result = await actions[action](); vm.flash = action === 'sync-facebook' ? `Facebook: ${vm.result.created} new, ${vm.result.duplicate} unchanged${vm.result.changed ? `, ${vm.result.changed} changed on Facebook (kept as first recorded)` : ''}. Nothing was posted.` : DONE[action]; vm.redirect = link(ctx, { tab, saved: action }); }
      catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
    }
  }
  const settings = await rep.settings(s);
  const ov = await rep.overview(s);
  const extra = { tab, settings, overview: ov, canManage: can(req.auth, 'admin'), saved: b.saved || '', widgetUrl: `${config.appUrl}/w/${settings.widget_token}`, layouts: WIDGET_LAYOUTS, balanceModes: ['single', 'rotate', 'fewest_reviews'] };
  if (tab === 'requests') { extra.requests = await rep.listRequests(s, { status: b.status }); extra.contacts = (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })); extra.lists = await listSmartLists(s); }
  // r11-crm BQ-12: Reviews is the unified list (every source, ?source= filter, Google rows read-only); Widgets keeps
  // the rows recorded here. Source states (connected / not connected) show on Overview and Reviews.
  if (tab === 'reviews') { extra.source = rep.MONITOR_SOURCES.includes(b.source) ? b.source : ''; extra.filter = ['negative', 'needs_response', 'spam', 'no_reply'].includes(b.filter) ? b.filter : ''; extra.rating = Number(b.rating) >= 1 && Number(b.rating) <= 5 ? Number(b.rating) : 0; extra.reviews = await rep.unifiedReviews(s, { source: extra.source, rating: extra.rating, filter: extra.filter }); extra.attention = await rep.attention(s); extra.monitorSources = rep.MONITOR_SOURCES; extra.contacts = (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })); } // journey: optional Customer on a review
  if (tab === 'widgets') { extra.reviews = await rep.listReviews(s); extra.reviewWidgets = await rep.listReviewWidgets(s); extra.reviewQrs = await rep.reviewQrCodes(s); } // Batch S: GHL-345 widgets + GHL-344 QR codes
  if (tab === 'overview') extra.invites = await rep.inviteProgress(s); // Batch S: GHL-355 invite goal + weekly trend
  if (tab === 'reviews') extra.disputes = await rep.listDisputes(s); // Batch S: D-A5-061 disputes
  if (tab === 'overview' && display.reputationOverviewW73) extra.range = await rep.overviewRange(s, { from: b.from, to: b.to }); // GHL-355
  if (tab === 'overview' && vel.velocityOn()) extra.velocity = await vel.velocityReport(s); // G-07: velocity panel (both shells read this vm)
  if (tab === 'setup') extra.wizard = await rep.wizardSteps(s); // GHL-342
  if (tab === 'ai') extra.ai = { status: rai.aiStatus(), summary: await rai.latestSummary(s), agents: await rai.listAgents(s), tones: TONES, unanswered: (await rep.unifiedReviews(s, { filter: 'no_reply' })).filter((r) => r.id != null && r.source !== 'google').slice(0, 50) };
  if (tab === 'listing-plan') extra.listingPlan = { settings: await rai.listingSettings(s), recap: await rai.listingRecap(s) };
  if (tab === 'testimonials') extra.testimonials = { collectors: await rai.listCollectors(s), items: await rai.listTestimonials(s) };
  if (tab === 'reviews' || tab === 'overview') extra.sources = await rep.sourceStatus(s);
  if (tab === 'settings') extra.email = await emailStatus(s.workspaceId); // field quick wins: outbound switch + mailbox
  vm.kpis = [{ label: 'Average rating', value: ov.average == null ? '—' : ov.average.toFixed(2) }, { label: 'Reviews', value: ov.total }, { label: 'Requests drafted', value: ov.requests.drafted || 0 }, { label: 'Requests planned', value: ov.requests.planned || 0 }];
  vm.head = {
    title: 'Reputation',
    tabs: [...tabList.map(([k, l]) => ({ label: l, href: link(ctx, { tab: k }), active: tab === k })), { label: 'Listings', href: `/local/listings?project=${ctx.project.id}`, active: false }],
    actions: [{ label: '+ Send review request', href: link(ctx, { tab: 'requests' }), primary: true }],
  };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
