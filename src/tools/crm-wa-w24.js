// GHL parity W2.4 (migration 357): WhatsApp templates, scheduled and rich sends, forms (WhatsApp Flows) and usernames, on /crm/whatsapp-templates.
// Every button is also an action for run_tool / the API (`args: { action, ... }`). Writing and checking a template needs nothing; anything
// that talks to Meta needs CRM_WA_ADVANCED=1 and a connected WhatsApp Business account, and every send still goes through the gates in
// src/crm/phone/messages.js (consent, quiet hours, daily cap, the 24-hour window). Template, form and opt-out changes are owner/admin;
// sending, scheduling and cancelling are open to anyone who may see the contact.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { config } from '../config.js';
import * as W from '../crm/wa-w24.js';
import * as R from '../crm/wa-rules-w24.js';
import * as WA from '../crm/whatsapp.js';
import { contactOwnSql } from '../field/job-access.js';
import { listLinks } from '../crm/sites.js';

const link = (ctx, extra = {}) => `/crm/whatsapp-templates?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const TABS = [['templates', 'Templates'], ['send', 'Send'], ['scheduled', 'Scheduled'], ['flows', 'Forms'], ['usernames', 'Usernames']];
const ANYONE = new Set(['schedule-template', 'cancel-scheduled', 'send-media', 'send-interactive', 'send-username']);
const DONE = {
  'save-template': 'Template saved as a draft. Submit it to Meta when it is ready.', 'submit-template': 'Sent to Meta. Its status shows here after review.', 'clone-template': 'Copied as a new draft.', 'delete-template': 'Template removed.',
  'save-optout': 'Opt-out button saved.', 'schedule-template': 'Scheduled. It goes out at that time only if the send gate is open.', 'cancel-scheduled': 'Canceled.', 'send-media': 'Message handled. See its status on the contact.', 'send-interactive': 'Message handled. See its status on the contact.',
  'save-flow': 'Form saved. Publish it to Meta to send it.', 'publish-flow': 'Form published.', 'send-username': 'Message handled. See its status on the contact.',
};

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (!ANYONE.has(action) && !can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; throw e; }
}

registerTool('crm/whatsapp-templates', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const s = scopeOf(ctx); const q0 = req.query;
  const done = await perform(ctx, {
    'save-template': (b, sc) => W.saveTemplate(sc, b), 'submit-template': (b, sc) => W.submitTemplate(sc, b), 'clone-template': (b, sc) => W.cloneTemplate(sc, b), 'delete-template': (b, sc) => W.deleteTemplate(sc, b),
    'save-optout': (b, sc) => W.saveOptout(sc, b), 'schedule-template': (b, sc) => W.scheduleTemplate(sc, b), 'cancel-scheduled': (b, sc) => W.cancelScheduled(sc, b),
    'send-media': (b, sc) => W.sendMedia(sc, b), 'send-interactive': (b, sc) => W.sendInteractive(sc, b), 'save-flow': (b, sc) => W.saveFlow(sc, b), 'publish-flow': (b, sc) => W.publishFlow(sc, b), 'send-username': (b, sc) => W.sendToUsername(sc, b),
  });
  const tab = TABS.some(([k]) => k === q0.tab) ? q0.tab : 'templates';
  const st = await WA.status(s);
  const canManage = can(req.auth, 'admin');
  const settingsHref = canManage ? `/settings/whatsapp?project=${ctx.project.id}` : null;
  const extra = { tab, flagOn: W.advancedOn(), mmLite: W.mmLiteOn(), connected: st.connected, gate: st.gate, canManage, settingsHref, categories: R.TEMPLATE_CATEGORIES, headerFormats: R.HEADER_FORMATS, limits: R.LIMITS, mediaKinds: R.MEDIA_KINDS, interactiveKinds: R.INTERACTIVE_KINDS, appUrl: config.appUrl };
  if (tab === 'templates') {
    extra.templates = await W.listTemplates(s);
    extra.editing = /^\d+$/.test(String(q0.edit || '')) ? extra.templates.find((t) => t.id === Number(q0.edit)) || null : null;
    extra.links = (await listLinks(s)).map((l) => ({ code: l.code, name: l.name }));
    const o = await q('SELECT optout_button_text, marketing_optout FROM crm_whatsapp_settings WHERE workspace_id=? AND project_id=?', [s.workspaceId, s.projectId]);
    extra.optout = { text: o[0]?.optout_button_text || 'Stop promotions', on: o[0] ? !!Number(o[0].marketing_optout) : true };
  } else if (tab === 'send' || tab === 'scheduled' || tab === 'usernames') {
    const own = await contactOwnSql(s, 'c');
    const like = q0.find ? `%${String(q0.find).slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%` : '';
    extra.find = String(q0.find || '');
    extra.contacts = await q(`SELECT c.id, c.name, c.phone FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.phone<>''${like ? ' AND (c.name LIKE ? OR c.phone LIKE ?)' : ''}${own.sql} ORDER BY c.name LIMIT 60`, [s.workspaceId, s.projectId, ...(like ? [like, like] : []), ...own.args]);
    extra.approved = (await W.listTemplates(s)).filter((t) => t.status === 'approved');
    extra.flows = (await W.listFlows(s)).filter((f) => f.status === 'published');
    if (tab === 'send') { const ml = await import('../crm/media-library.js'); extra.libraryFiles = (await ml.listMedia(s, {})).slice(0, 100).map((f) => ({ id: f.id, filename: f.filename, kind: f.kind })); } // Batch R2 D-A2-123: the media picker
    if (tab === 'scheduled') extra.scheduled = await W.listScheduled(s);
    if (tab === 'usernames') extra.identities = await W.listIdentities(s);
  } else if (tab === 'flows') {
    extra.flows = await W.listFlows(s);
    extra.submissions = await W.listSubmissions(s);
    extra.fieldTypes = R.FLOW_FIELD_TYPES;
  }
  const vm = {
    state: 'ok', view: 'crm-whatsapp-w24',
    head: { title: 'WhatsApp templates', tabs: TABS.map(([k, l]) => ({ label: l, href: link(ctx, k === 'templates' ? {} : { tab: k }), active: k === tab })), actions: settingsHref ? [{ label: 'WhatsApp settings', href: settingsHref }] : [] },
    kpis: [{ label: 'Live calls to Meta', value: W.advancedOn() ? 'on' : 'off' }, { label: 'Account', value: st.connected ? 'connected' : 'not connected' }, { label: 'Approved templates', value: st.approved_templates }],
    source: { name: 'RankHub CRM (own records); Meta WhatsApp Cloud API when connected', cost: 0 }, extra,
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; const held = done.result?.status === 'blocked' || done.result?.status === 'failed'; if (held) vm.flash = `Not sent: ${done.result.reason}`; else vm.redirect = link(ctx, { tab: ['schedule-template', 'cancel-scheduled'].includes(done.action) ? 'scheduled' : ['send-media', 'send-interactive', 'send-username'].includes(done.action) ? (done.action === 'send-username' ? 'usernames' : 'send') : ['save-flow', 'publish-flow'].includes(done.action) ? 'flows' : 'templates', saved: done.action }); }
  return vm;
}, { cost: 'local' });
