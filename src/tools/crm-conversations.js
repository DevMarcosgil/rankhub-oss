// Conversations (three-pane inbox) and Marketing > Campaigns (GHL lane batch B3), laid out like GoHighLevel with our own
// words: Conversations | Snippets | Analytics | Settings. Sending is OFF: drafts are saved, "Send" records why it is
// blocked. Members work the inbox; owner/admin edit snippets and campaigns; viewers read.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { can as teamCan } from '../field/team.js';
import * as msg from '../crm/messaging.js';
import * as adsManager from '../ads/manager.js'; // Batch T D-A5-040: run a WhatsApp thread as an ad draft
import * as crm from '../crm/store.js';
import { listSmartLists } from '../crm/depth.js';
import { emailStatus, sendCampaign } from '../crm/email-out.js';
import { listViews, readView, saveView, deleteView } from '../crm/inbox-views.js';
import { getSlaSettings, saveSlaSettings, slaOverview } from '../crm/inbox-sla.js';
import { listWidgets, saveWidget } from '../crm/chat-widget.js';
import { cleanFilters, describeFilters } from '../crm/view-rules.js';
import { humanDuration } from '../crm/sla-rules.js';
import * as WA from '../crm/whatsapp.js';
import { cleanKind, cleanJobId, jobChoices } from '../crm/inbox-job-filter.js'; // RX-w5-23
import { searchJobsForPicker } from '../field/job-picker.js';
import { contactChoices, requireComposeTarget } from '../field/job-compose.js'; // RX-w1-43
import * as w21 from '../crm/inbox-w21.js'; // W2.1
import { threadCards, cardAction } from '../crm/thread-cards.js';
import { config } from '../config.js'; // lane I GHL-044
import { connectMailbox, disconnectMailbox, listMailboxes, personalInboxEnabled } from '../crm/personal-mailbox.js'; // D-A2-020
import { createFromPreset, releaseFlagged, dismissFlagged } from '../crm/chat-widget.js';
import { PRESETS, DAYS, DAY_LABELS, FLAG_LABELS } from '../crm/chat-rules-w21.js';
import { SHORTCUTS, COND_FIELDS, ATTACH_LIMITS } from '../crm/inbox-rules-w21.js';
import * as REC from '../crm/phone/recordings.js'; // lane C GHL-046: recording player in the call thread (CRM_CALL_RECORDING_PLAYER)
import * as FN from '../crm/phone/from-number.js'; // lane C D-A2-015: pick the sending number of a text draft (CRM_SMS_FROM_NUMBER)

// W2.1: snippets belong to whoever made them (members keep personal ones); the snippet rules decide who may change a shared one.
const OWNER_ACTIONS = new Set(['save-campaign', 'snapshot', 'send-campaign', 'save-sla', 'save-widget', 'save-folder', 'delete-folder', 'widget-preset', 'release-flagged', 'dismiss-flagged']);
const DONE = {
  'open': 'Conversation ready.', 'open-collaborator': 'Conversation ready.', 'draft': 'Draft saved. Sending is off, so it stays a draft.', 'note': 'Internal note added.', 'log-inbound': 'Message logged.',
  'send': 'Not sent: see the reason on the message.', 'discard': 'Draft discarded.', 'update': 'Conversation updated.', 'unread': 'Marked unread.',
  'consent': 'Consent recorded.', 'save-template': 'Snippet saved.', 'delete-template': 'Snippet deleted.', 'save-campaign': 'Campaign saved.',
  'snapshot': 'Audience frozen and drafts prepared. Nothing was sent.',
  'save-view': 'View saved.', 'delete-view': 'View deleted.', 'save-sla': 'Response-time target saved.', 'save-widget': 'Chat widget saved.', 'reply': 'Reply sent to the chat.',
  'bulk': 'Done.', 'follow': 'Follow setting saved.', 'save-folder': 'Folder saved.', 'delete-folder': 'Folder deleted. Its snippets moved to no folder.', 'upload-start': 'Upload link ready.', 'upload-complete': 'File ready to attach.',
  'append-inbound': 'Message added to the thread.', 'chat-open': 'Chat ready.', 'chat-group': 'Group created.', 'chat-send': 'Sent.', 'chat-add': 'Person added.', 'chat-leave': 'You left the group.',
  'run-ad': 'Ad draft made from this thread. Finish its budget and targeting in the Ad Manager.',
  'mailbox-connect': 'Mailbox connected. Mail to and from your contacts will appear in the inbox.', 'mailbox-disconnect': 'Mailbox disconnected.', 'widget-preset': 'Widget created from the ready-made look.', 'release-flagged': 'Held messages released into the inbox.', 'dismiss-flagged': 'Held messages dismissed.',
  'send-campaign': 'Campaign queued. Each email is checked again for consent, quiet hours and the daily limit as it goes out.',
  'card-action': 'Done. The card shows the new state.',
};
const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const canMoney = (s) => teamCan(s, 'money.view'); // #83 money.view (plan ruling 21)
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role, via: String(ctx.req?.url || '').startsWith('/api/') ? 'api' : undefined });

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (OWNER_ACTIONS.has(action) && !can(req.auth, 'admin')) return { statusCode: 403, error: 'Only an owner or admin can change this.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; if (e instanceof SyntaxError) return { action, statusCode: 400, error: 'Invalid JSON' }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action]; if (back) vm.redirect = back; }
  return vm;
}

function head(ctx, active) {
  return {
    title: 'Conversations',
    tabs: [
      { label: 'Conversations', href: link(ctx, '/crm/conversations'), active: active === 'inbox' },
      { label: 'Snippets', href: link(ctx, '/crm/conversations', { tab: 'snippets' }), active: active === 'snippets' },
      { label: 'Team chat', href: link(ctx, '/crm/conversations', { tab: 'team' }), active: active === 'team' },
      { label: 'Analytics', href: link(ctx, '/crm/conversations', { tab: 'analytics' }), active: active === 'analytics' },
      { label: 'Settings', href: link(ctx, '/crm/conversations', { tab: 'settings' }), active: active === 'settings' },
    ],
    actions: [{ label: '+ New message', href: link(ctx, '/crm/conversations', { compose: '1' }), primary: true }],
  };
}

registerTool('crm/conversations', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Conversations belong to a project (one per brand or business).' };
  const done = await perform(ctx, {
    'open': async (b, s) => { if (b.job) await requireComposeTarget(s, b); return msg.openConversation(s, b); }, // RX-w1-43: opened from a job, the contact must be on that job (src/field/job-compose.js)
    'card-action': async (b, s) => {
      if (String(b.card_action || '').startsWith('card-invoice') &&
          (!(await canMoney(s)) || !(await teamCan(s, 'money.edit')))) crm.fail(403, 'Invoice actions need financial editing access');
      return cardAction(s, b);
    },
    'open-collaborator': (b, s) => msg.openForCollaborator(s, b), // jn107: email an adjuster from a field job
    'draft': (b, s) => msg.saveDraft(s, b),
    'note': (b, s) => msg.addNote(s, b),
    'log-inbound': (b, s) => msg.logInbound(s, b),
    // Lane C D-A2-015: with CRM_SMS_FROM_NUMBER on, a text draft may carry the number it goes out from (picked on the Send form).
    'send': async (b, s) => { if (FN.fromNumberOn() && b.from_number_id !== undefined) await FN.setDraftFrom(s, b); return msg.requestSend(s, b); },
    'discard': (b, s) => msg.discardDraft(s, b),
    'update': (b, s) => msg.updateConversation(s, b),
    'unread': (b, s) => msg.markUnread(s, b),
    'reply': (b, s) => msg.sendChatReply(s, b), // website chat: write and release in one step
    'save-view': (b, s) => saveView(s, b), // any member may keep a private or shared view; only its owner or an admin changes it
    'delete-view': (b, s) => deleteView(s, b),
    'save-sla': (b, s) => saveSlaSettings(s, b),
    'save-widget': (b, s) => saveWidget(s, b),
    'consent': (b, s) => msg.setConsent(s, b),
    'save-template': (b, s) => msg.saveTemplate(s, b),
    'delete-template': (b, s) => msg.deleteTemplate(s, b),
    'bulk': (b, s) => w21.bulkConversations(s, b), // W2.1 GHL-039
    'follow': (b, s) => w21.setFollow(s, b),
    'save-folder': (b, s) => w21.saveFolder(s, b), // F-127
    'delete-folder': (b, s) => w21.deleteFolder(s, b),
    'upload-start': (b, s) => w21.startUpload(s, b), // D-A2-051: signed upload link for API clients
    'upload-complete': (b, s) => w21.completeUpload(s, b),
    'append-inbound': (b, s) => msg.appendInbound(s, b), // GHL-049
    'run-ad': async (b, s) => { const { messages } = await msg.readConversation(s, b.conversation_id, { markRead: false }); const last = [...messages].reverse().find((m) => String(m.body || '').trim()); return adsManager.draftFromPost(s, { text: last?.body || '', name: 'WhatsApp thread ad' }); }, // Batch T D-A5-040 (draftFromPost refuses while CRM_ADS_RUN_AS_AD is off)
    'mailbox-connect': (b, s) => connectMailbox(s, b), // D-A2-020, off unless CRM_PERSONAL_INBOX=1; every login connects only its own
    'mailbox-disconnect': (b, s) => disconnectMailbox(s, b),
    'chat-open': (b, s) => w21.openDirect(s, b), // GHL-038 team chat
    'chat-group': (b, s) => w21.createGroup(s, b),
    'chat-send': (b, s) => w21.sendChatMessage(s, b),
    'chat-add': (b, s) => w21.addChatMember(s, b),
    'chat-leave': (b, s) => w21.leaveChat(s, b),
    'widget-preset': (b, s) => createFromPreset(s, b), // GHL-32
    'release-flagged': (b, s) => releaseFlagged(s, b), // D-A2-077
    'dismiss-flagged': (b, s) => dismissFlagged(s, b),
  });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const tab = ['snippets', 'team', 'analytics', 'settings'].includes(q0.tab) ? q0.tab : 'inbox';
  const vm = { state: 'ok', view: 'crm-conversations', head: head(ctx, tab), source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const es = await emailStatus(ctx.workspace.id);
  const extra = { tab, sending: msg.sendingStatus(), email: { on: es.on, reason: es.reason, adapter: es.adapter }, canManage: can(ctx.req.auth, 'admin'), composing: q0.compose === '1', composeTpl: q0.tpl === '1', prefillSubject: String(q0.subject || '').slice(0, 200), shortcuts: SHORTCUTS, condFields: COND_FIELDS, attachLimits: ATTACH_LIMITS, role: ctx.user.role, meId: ctx.user.id };
  if (tab === 'inbox') {
    // A saved view supplies the whole filter set; otherwise the filters come from the page's own controls.
    extra.views = await listViews(s);
    let active = null;
    if (q0.view) { try { active = await readView(s, q0.view); } catch (e) { if (!e.crm) throw e; } }
    const condText = q0.conds || [1, 2, 3].map((i) => (q0[`cond_f_${i}`] && q0[`cond_v_${i}`] ? `${q0[`cond_f_${i}`]}:${q0[`cond_v_${i}`]}` : '')).filter(Boolean).join(';'); // three condition rows on the page, or the conds text from a link / the API
    const f = active ? active.filters : cleanFilters({ filter: q0.filter, channel: q0.channel, assigned: q0.assigned, tag: q0.tag, sla: q0.sla, search: q0.search, direction: q0.direction, follower: q0.follower, mention: q0.mention, conds: condText, match: q0.match, sort: q0.sort });
    const filter = f.filter;
    extra.filter = filter; extra.channel = f.channel || ''; extra.search = f.search || ''; extra.assigned = f.assigned || ''; extra.tag = f.tag || ''; extra.slaFilter = f.sla || '';
    extra.direction = f.direction || ''; extra.follower = f.follower || ''; extra.mention = f.mention || ''; extra.conds = f.conds || ''; extra.match = f.match || 'all'; extra.sort = f.sort || 'newest';
    // RX-w5-23: All / Emails / Texts tabs and the per-job filter. They live in the URL (kind=emails|texts, job=<id>), not in saved views.
    extra.kind = cleanKind(q0.kind); extra.job = cleanJobId(q0.job) || (String(q0.job ?? '').trim() ? '0' : ''); // a job value that is not an id matches nothing, it never widens the list
    extra.jobs = await jobChoices(s);
    extra.jobPicked = extra.job ? (extra.jobs.find((j) => String(j.id) === extra.job) || null) : null;
    extra.activeView = active ? { id: active.id, name: active.name, shared: active.shared, mine: active.mine, summary: describeFilters(f) } : null;
    extra.sla = await getSlaSettings(s.workspaceId);
    extra.conversations = await msg.listConversations(s, { filter, channel: extra.channel, search: extra.search, assigned: extra.assigned, tag: extra.tag, sla: extra.slaFilter, direction: extra.direction, follower: extra.follower, mention: extra.mention, conds: extra.conds, match: extra.match, sort: extra.sort, kind: extra.kind, job: extra.job });
    const opened = ['open', 'open-collaborator'].includes(done.action);
    const openId = Number(q0.c || (opened ? done.result?.id : 0) || q0.conversation_id) || null;
    if (openId) {
      try {
        const { conversation, messages, firstUnreadId, followers } = await msg.readConversation(s, openId, { markRead: ctx.req.method === 'GET' });
        const contact = await crm.readContact(s, conversation.contact_id);
        extra.thread = { conversation, messages, contact, firstUnreadId, followers, following: followers.some((f) => Number(f.id) === Number(s.userId)),
          cards: await threadCards(s, contact, { canMoney: await canMoney(s), peek: !!config.crm?.threadCardPeek, isAdmin: can(ctx.req.auth, 'admin'), actions: !!config.crm?.threadCardActions }),
          consent: await msg.consentFor(s, contact.id),
          // Plan ruling 21: no amount for a login without money.view (the panel shows none; ?format=json did).
          deals: await q(`SELECT o.id, o.title, ${(await canMoney(s)) ? 'o.amount_cents, ' : ''}o.status, st.name AS stage FROM crm_opportunities o JOIN crm_stages st ON st.id=o.stage_id AND st.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.archived_at IS NULL ORDER BY o.id DESC LIMIT 20`, [s.workspaceId, s.projectId, contact.id]),
          tasks: await q('SELECT id, title, due_at FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=? AND completed_at IS NULL ORDER BY due_at IS NULL, due_at LIMIT 20', [s.workspaceId, s.projectId, contact.id]),
          appointments: await q("SELECT a.id, a.title, a.start_ms, a.status FROM crm_appointments a WHERE a.workspace_id=? AND a.project_id=? AND a.contact_id=? AND a.start_ms>=? AND a.status<>'cancelled' ORDER BY a.start_ms LIMIT 10", [s.workspaceId, s.projectId, contact.id, Date.now() - 86400000]),
          notes: await crm.listNotes(s, contact.id),
          templates: await msg.listTemplates(s, conversation.channel),
          folders: await w21.listFolders(s),
          waTemplates: conversation.channel === 'whatsapp' ? await WA.approvedTemplates(s) : [], // 2026-10-31: Meta templates for a closed 24-hour window
        };
        // Lane C GHL-046: a call message with a Twilio recording gets a player (the browser loads it from Twilio only on play).
        if (REC.playerOn() && conversation.channel === 'call') {
          const recs = await REC.recordingsForMessages(s, messages.map((m) => m.id), { manager: extra.canManage, userId: s.userId });
          for (const m of messages) { const r = recs.get(Number(m.id)); if (r) m.recording = r; }
        }
        // Lane C D-A2-015: the project's texting numbers for the Send form's "Send from" picker.
        if (FN.fromNumberOn() && conversation.channel === 'sms') extra.thread.fromNumbers = await FN.textNumbers(s);
        if (conversation.channel === 'whatsapp') extra.thread.runAsAd = config.crm?.adsRunAsAd === true; // Batch T D-A5-040
        if (conversation.channel === 'email') extra.thread.jobFiles = await (await import('../field/send-dialog.js')).attachableFiles(s, { contactId: contact.id }).catch(() => []); // Roofr L5 RX-w5-25: files of this contact's jobs
      } catch (e) { if (!e.crm) throw e; }
    }
    extra.members = await q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? ORDER BY id LIMIT 100', [s.workspaceId]);
    extra.canPickJob = await teamCan(s, 'jobs.view');
    extra.composeJob = extra.canPickJob ? cleanJobId(q0.compose_job) : '';
    extra.addressSearch = String(q0.compose_address || '').trim().slice(0, 80);
    extra.contactSearch = String(q0.compose_contact || '').trim().slice(0, 80);
    extra.composeJobs = extra.canPickJob && extra.addressSearch ? await searchJobsForPicker(s, extra.addressSearch) : [];
    extra.contacts = extra.composeJob ? await contactChoices(s, extra.composeJob) :
      (await crm.listContacts(s, { limit: 100, search: extra.contactSearch })).items.map(c => ({id: c.id, name: c.name}));
  } else if (tab === 'snippets') {
    extra.snippetSearch = String(q0.snippet_search || '').slice(0, 80); extra.snippetFolder = String(q0.folder || '');
    extra.templates = await msg.listTemplates(s, undefined, { search: extra.snippetSearch, folder: extra.snippetFolder });
    extra.allTemplates = extra.snippetSearch || extra.snippetFolder ? await msg.listTemplates(s) : extra.templates;
    extra.folders = await w21.listFolders(s);
    extra.editing = Number(q0.edit) || null;
    if (extra.editing) extra.editingFiles = await w21.snippetFiles(s, extra.editing);
  } else if (tab === 'team') {
    extra.chats = await w21.listChats(s); extra.teammates = await w21.teammates(s);
    const open = Number(q0.chat || (['chat-open', 'chat-group'].includes(done.action) ? done.result?.id : 0)) || null;
    if (open) { try { extra.chat = await w21.readChat(s, open, { markRead: ctx.req.method === 'GET' }); } catch (e) { if (!e.crm) throw e; } }
  } else if (tab === 'analytics') {
    extra.analytics = await msg.analytics(s, q0.days);
    const ov = await slaOverview(s, q0.days);
    extra.slaOverview = { ...ov, avg_label: humanDuration(ov.avg_seconds), median_label: humanDuration(ov.median_seconds) };
  } else {
    extra.sla = await getSlaSettings(s.workspaceId);
    extra.personalInbox = { enabled: personalInboxEnabled(), boxes: await listMailboxes(s), oauth: config.crm?.mailboxOauth ? ['google', 'microsoft'].map((p) => ({ provider: p, label: p === 'google' ? 'Gmail' : 'Outlook', url: `/mailbox/login/${p}?project=${ctx.project.id}` })) : [] };
    extra.widgets = extra.canManage ? await listWidgets(s) : [];
    if (extra.canManage) { extra.presets = PRESETS; extra.insights = await w21.widgetInsights(s, q0.days); extra.flagged = await w21.listFlagged(s); extra.days = DAYS; extra.dayLabels = DAY_LABELS; extra.flagLabels = FLAG_LABELS; extra.fieldChoices = await q("SELECT field_key AS `key`, label FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='contact' AND archived_at IS NULL AND field_type IN ('text','textarea','number','email','url','date') ORDER BY position, id LIMIT 100", [s.workspaceId, s.projectId]); }
    extra.editingWidget = Number(q0.widget) || null;
    extra.consentCounts = await q('SELECT channel, status, suppressed, COUNT(*) AS n FROM crm_consent WHERE workspace_id=? AND project_id=? GROUP BY channel, status, suppressed', [s.workspaceId, s.projectId]);
  }
  const unread = tab === 'inbox' ? extra.conversations.filter((c) => c.unread).length : null;
  vm.kpis = tab === 'inbox' ? [{ label: 'Open conversations', value: extra.conversations.length }, { label: 'Unread', value: unread }, ...(extra.sla?.enabled ? [{ label: 'Overdue replies', value: extra.conversations.filter((c) => c.sla_state === 'overdue').length }] : []), { label: 'Sending', value: extra.sending.enabled ? 'On (no provider)' : 'Off' }] : [];
  vm.extra = extra;
  const keep = {};
  if (tab !== 'inbox') keep.tab = tab;
  const cid = q0.conversation_id || (['open', 'open-collaborator'].includes(done.action) ? done.result?.id : null);
  if (tab === 'inbox' && cid) keep.c = String(cid);
  if (tab === 'inbox' && cid && cleanJobId(q0.job)) keep.job = cleanJobId(q0.job); // RX-w1-43: a thread opened from a job keeps its Back to job link
  if (done.action === 'open' && cleanJobId(q0.job) && q0.tpl === '1') keep.tpl = '1'; // from template: the template picker is the first thing in the composer
  if (done.action === 'save-view' && done.result?.id) keep.view = String(done.result.id);
  if (done.action === 'save-widget') keep.tab = 'settings';
  if (['widget-preset', 'release-flagged', 'dismiss-flagged'].includes(done.action)) keep.tab = 'settings';
  if (['save-template', 'delete-template', 'save-folder', 'delete-folder'].includes(done.action)) keep.tab = 'snippets';
  if (['chat-open', 'chat-group', 'chat-send', 'chat-add', 'chat-leave'].includes(done.action)) { keep.tab = 'team'; const ch = q0.chat_id || done.result?.id; if (ch && done.action !== 'chat-leave') keep.chat = String(ch); }
  if (done.action === 'bulk') for (const k of ['filter', 'channel', 'assigned', 'tag', 'sla', 'search', 'view', 'direction', 'follower', 'mention', 'conds', 'match', 'sort']) if (q0[k]) keep[k] = String(q0[k]).slice(0, 200);
  if (q0.subject && ['open', 'open-collaborator'].includes(done.action)) keep.subject = String(q0.subject).slice(0, 200); // prefill from a field job
  if (done.action === 'consent' && q0.conversation_id) keep.c = String(q0.conversation_id);
  if (done.action === 'unread') { // V07: land on the list with the thread closed (opening it would mark it read again), same filter and view
    delete keep.c;
    for (const k of ['filter', 'channel', 'assigned', 'tag', 'sla', 'search', 'view']) if (q0[k]) keep[k] = String(q0[k]).slice(0, 200);
  }
  return finish(vm, done, done.action ? link(ctx, '/crm/conversations', { ...keep, saved: done.action }) : null);
}, { cost: 'local' });

registerTool('crm/campaigns', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const done = await perform(ctx, {
    'save-campaign': (b, s) => msg.saveCampaign(s, b),
    'snapshot': (b, s) => msg.snapshotCampaign(s, b),
    'send-campaign': (b, s) => sendCampaign(s, b), // jn107: refused while Outbound email is off
  });
  const s = scopeOf(ctx); const q0 = ctx.req.query;
  const campaigns = await msg.listCampaigns(s);
  let preview = null;
  if (q0.preview) { try { preview = await msg.previewCampaign(s, q0.preview); } catch (e) { if (!e.crm) throw e; } }
  const vm = {
    state: 'ok', view: 'crm-campaigns',
    head: { title: 'Marketing', tabs: [{ label: 'Campaigns', href: link(ctx, '/crm/campaigns'), active: true }, { label: 'Templates', href: link(ctx, '/crm/conversations', { tab: 'snippets' }), active: false }], actions: [{ label: '+ New campaign', href: link(ctx, '/crm/campaigns', { add: '1' }), primary: true }] },
    kpis: [{ label: 'Campaigns', value: campaigns.length }, { label: 'Email', value: (await emailStatus(ctx.workspace.id)).on ? 'On (SMTP)' : 'Off' }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { campaigns, preview, lists: await listSmartLists(s), canManage: can(ctx.req.auth, 'admin'), adding: q0.add === '1', sending: msg.sendingStatus(), email: await emailStatus(ctx.workspace.id) },
  };
  const back = done.action === 'save-campaign' && done.result?.id ? link(ctx, '/crm/campaigns', { preview: String(done.result.id), saved: done.action }) : link(ctx, '/crm/campaigns', { saved: String(done.action || '') });
  return finish(vm, done, done.action ? back : null);
}, { cost: 'local' });
