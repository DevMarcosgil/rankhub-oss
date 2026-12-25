// jn107 (JN-289/083): "Email" from a field job. Wraps the field/job handler (loaded in the late pass of tools/index.js,
// after field.js) to list who can be emailed from the job: its CRM contact and the job's collaborators with an email
// (adjuster, inspector, supplier...). The buttons open a draft in Conversations; sending follows the workspace's
// Outbound email switch like any other draft.
import { getTool, registerTool } from './registry.js';
import { q } from '../db.js';

const prev = getTool('field/job')?.handler;
if (prev) {
  registerTool('field/job', async (ctx) => {
    const vm = await prev(ctx);
    const job = vm?.extra?.record?.job;
    if (vm?.state !== 'ok' || !job || !ctx.project) return vm;
    const targets = [];
    if (job.contact_id) {
      const c = (await q('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [job.contact_id, ctx.workspace.id, ctx.project.id]))[0];
      if (c?.email) targets.push({ kind: 'customer', label: c.name, contact_id: c.id });
    }
    const people = await q("SELECT id, name, kind FROM field_collaborators WHERE job_id=? AND workspace_id=? AND project_id=? AND email IS NOT NULL AND email<>'' ORDER BY FIELD(kind,'adjuster','inspector','sub','supplier','other'), id LIMIT 10", [job.id, ctx.workspace.id, ctx.project.id]).catch(() => []);
    for (const p of people) targets.push({ kind: p.kind, label: p.name, collaborator_id: p.id });
    vm.extra.email_targets = targets;
    vm.extra.email_subject = `${job.job_code}${job.address ? ` · ${job.address}` : ''}`.slice(0, 200);
    return vm;
  }, { cost: 'local' });
}

// ---- r13-crm ----
// Round 13 track 3 (CRM / GoHighLevel marketing). Loaded in the late pass of tools/index.js (after crm-conversations.js),
// so these registrations win:
//   crm/campaigns       BQ-19 block builder + preview + merge-field check, GHL #45 saved email templates, click stats.
//                       Sending stays OFF: save, edit, preview and snapshot never call the email transport; Send is the
//                       existing jn107 path, refused while Outbound email is off.
//   crm/manual-actions  GHL #5 the per-user queue a workflow "Manual action" step fills. Done / Skip; nothing is sent.
//   crm/audit-log       GHL #85 owner/admin audit screen (CRM activity, members/roles, settings, Job Log) + CSV.
//   crm/contracts       GHL #31 contract templates, in-person signing, completion certificate.
import { can } from '../security.js';
import * as msg from '../crm/messaging.js';
import * as mailC from '../crm/mail-campaign.js'; // KW Wave 3 F9: direct-mail channel
import * as campSocial from '../crm/campaign-social.js'; // KW Wave 3 F10: social drafts from a campaign
import { listSmartLists } from '../crm/depth.js';
import { emailStatus, sendCampaign } from '../crm/email-out.js';
import * as et from '../crm/email-templates.js';
import { BLOCK_TYPES, BLOCK_LABELS, readBlocks } from '../crm/email-builder.js';
import * as ma from '../crm/manual-actions.js';
import * as audit from '../crm/audit-log.js';
import * as ct from '../crm/contracts.js';
import { config } from '../config.js';
import * as cw from '../crm/contract-w63.js'; // W6.3: sending for signature, settings, files, library
import * as sg from '../crm/contract-signers-w64d.js'; // lane A: several signers, timeline, share a template (flags off)
import { teamChoices } from '../crm/pay-prefs.js';
import * as team from '../field/team.js';

const r13link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const r13scope = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
// One POST action: { action, result } | { action, statusCode, error } | {} (GET).
async function r13perform(ctx, actions, { admin = new Set() } = {}) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (admin.has(action) && !can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
  try { return { action, result: await actions[action](req.query, r13scope(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; if (e instanceof SyntaxError) return { action, statusCode: 400, error: 'Invalid JSON' }; throw e; }
}
function r13finish(vm, done, back, labels) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = labels[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}

// ---------- Marketing > Campaigns ----------
const CAMPAIGN_DONE = {
  'save-campaign': 'Campaign saved.', 'snapshot': 'Audience frozen and drafts prepared. Nothing was sent.',
  'send-campaign': 'Campaign queued. Each email is checked again for consent, quiet hours and the daily limit as it goes out.',
  'add-block': 'Block added.', 'update-block': 'Block saved.', 'move-block': 'Block moved.', 'remove-block': 'Block removed.', 'set-blocks': 'Blocks saved.',
  'save-email-template': 'Template saved.', 'duplicate-email-template': 'Template duplicated.', 'delete-email-template': 'Template deleted.', 'use-email-template': 'Campaign started from the template.',
  'freeze-mail': 'Mailing audience frozen. Nothing has been printed or sent.',
  'export-mail': 'Mailing pack exported. Download the pack from the campaign below.',
  'mark-mailed': 'Pieces marked as mailed.',
  'schedule-social': 'Social draft created. It waits in Social planner for approval; nothing was posted.',
};
const CAMPAIGN_ADMIN = new Set(Object.keys(CAMPAIGN_DONE));
const BLOCK_ACTIONS = ['add-block', 'update-block', 'move-block', 'remove-block', 'set-blocks'];
registerTool('crm/campaigns', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const q0 = ctx.req.query;
  const done = await r13perform(ctx, {
    // Email with blocks (or no body) goes to the builder; SMS (or an email with a plain body) keeps the jn107 path.
    // Direct mail (F9) has its own module: messaging's channel gate does not know 'mail', and letters are not messages.
    'save-campaign': (b, s) => ((b.channel || 'email') === 'mail' ? mailC.saveMailCampaign(s, b)
      : (b.channel || 'email') === 'email' && (b.blocks != null || b.template_id || !b.body) ? et.saveCampaignContent(s, b) : msg.saveCampaign(s, b)),
    'snapshot': async (b, s) => { const r = await msg.snapshotCampaign(s, b); const att = await et.attachRendered(s, r.id); return { ...r, rendered: att.rendered }; },
    'send-campaign': (b, s) => sendCampaign(s, b), // jn107: refused while Outbound email is off
    'freeze-mail': (b, s) => mailC.freezeMailCampaign(s, b),
    'export-mail': (b, s) => mailC.exportMailPack(s, b),
    'mark-mailed': (b, s) => mailC.markMailed(s, b),
    'schedule-social': (b, s) => campSocial.scheduleFromCampaign(s, b),
    'add-block': (b, s) => et.addBlock(s, b), 'update-block': (b, s) => et.updateBlock(s, b), 'move-block': (b, s) => et.moveBlock(s, b),
    'remove-block': (b, s) => et.removeBlock(s, b), 'set-blocks': (b, s) => et.setBlocks(s, b),
    'save-email-template': (b, s) => et.saveTemplate(s, b), 'duplicate-email-template': (b, s) => et.duplicateTemplate(s, b),
    'delete-email-template': (b, s) => et.deleteTemplate(s, b), 'use-email-template': (b, s) => et.campaignFromTemplate(s, b),
  }, { admin: CAMPAIGN_ADMIN });
  const s = r13scope(ctx);
  const tab = q0.tab === 'templates' ? 'templates' : 'campaigns';
  const canManage = can(ctx.req.auth, 'admin');
  const campaigns = await msg.listCampaigns(s);
  const templates = await et.listTemplates(s, { category: tab === 'templates' ? String(q0.category || '') : '' });
  let preview = null; let editor = null; let stats = null; let mail = null; let socialDrafts = [];
  const focus = q0.preview || q0.edit;
  // F9: a mail campaign previews through the mail module (postal reachability, pieces) —
  // the generic preview/snapshot/send path must never run on it.
  if (focus) {
    try {
      const row = campaigns.find((c) => Number(c.id) === Number(focus));
      if (row?.channel === 'mail') {
        const mp = await mailC.previewMailCampaign(s, focus);
        const lp = await mailC.listMailPieces(s, focus);
        mail = { campaign: mp.campaign, rows: mp.rows, eligible: mp.eligible, excluded: mp.excluded, counts: lp.counts, pieces: lp.pieces };
      }
      socialDrafts = await campSocial.campaignSocialDrafts(s, focus).catch(() => []);
    } catch (e) { if (!e.crm) throw e; }
  }
  if (focus && !mail) {
    try {
      preview = await msg.previewCampaign(s, focus);
      const k = await et.readCampaign(s, focus);
      stats = await et.campaignStats(s, k.id);
      if (k.channel === 'email') {
        const sample = /^\d+$/.test(String(q0.as || '')) ? Number(q0.as) : (preview.rows.find((r) => r.eligibility === 'eligible') || preview.rows[0])?.contact_id || null;
        const pv = await et.previewEmail(s, { blocks: k.blocks, subject: k.subject, contactId: sample });
        editor = { target: 'campaign', id: Number(k.id), blocks: k.blocks, subject: k.subject, editable: k.status === 'draft' && canManage, html: pv.html, links: pv.links, check: pv.check, sample };
      }
    } catch (e) { if (!e.crm) throw e; }
  }
  let template = null;
  if (tab === 'templates' && q0.template) {
    try {
      const t = await et.readTemplate(s, q0.template);
      const blocks = readBlocks(t.blocks);
      const pv = await et.previewEmail(s, { blocks, subject: t.subject });
      template = { id: Number(t.id), name: t.name, subject: t.subject, category: t.category || '', revision: t.revision, blocks, editor: { target: 'template', id: Number(t.id), blocks, subject: t.subject, editable: canManage, html: pv.html, links: pv.links, check: pv.check } };
    } catch (e) { if (!e.crm) throw e; }
  }
  const email = await emailStatus(ctx.workspace.id);
  const vm = {
    state: 'ok', view: 'crm-campaigns',
    head: { title: 'Marketing', tabs: [
      { label: 'Campaigns', href: r13link(ctx, '/crm/campaigns'), active: tab === 'campaigns' },
      { label: 'Email templates', href: r13link(ctx, '/crm/campaigns', { tab: 'templates' }), active: tab === 'templates' },
      { label: 'Snippets', href: r13link(ctx, '/crm/conversations', { tab: 'snippets' }), active: false },
    ], actions: tab === 'templates' ? [{ label: '+ New template', href: r13link(ctx, '/crm/campaigns', { tab: 'templates', add: '1' }), primary: true }] : [{ label: '+ New campaign', href: r13link(ctx, '/crm/campaigns', { add: '1' }), primary: true }] },
    kpis: [{ label: 'Campaigns', value: campaigns.length }, { label: 'Email templates', value: templates.length }, { label: 'Email', value: email.on ? 'On (SMTP)' : 'Off' }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { tab, campaigns, preview, editor, stats, templates, template, categories: et.CATEGORIES, category: String(q0.category || ''), lists: await listSmartLists(s), canManage, adding: q0.add === '1', sending: msg.sendingStatus(), email, blockTypes: BLOCK_TYPES, blockLabels: BLOCK_LABELS, merge: canManage ? await et.mergeCatalog(s) : null,
      mail, socialDrafts, socialChannels: campSocial.SOCIAL_CHANNELS },
  };
  // Where a browser form post lands afterwards.
  const r = done.result || {};
  let back = r13link(ctx, '/crm/campaigns', { saved: String(done.action || '') });
  const isTpl = q0.target === 'template' || ['save-email-template', 'duplicate-email-template'].includes(done.action);
  if (['save-campaign', 'use-email-template'].includes(done.action) && r.id) back = r13link(ctx, '/crm/campaigns', { edit: String(r.id), saved: done.action });
  else if (BLOCK_ACTIONS.includes(done.action) && r.id) back = isTpl ? r13link(ctx, '/crm/campaigns', { tab: 'templates', template: String(r.id), saved: done.action }) : r13link(ctx, '/crm/campaigns', { edit: String(r.id), saved: done.action });
  else if (isTpl && r.id) back = r13link(ctx, '/crm/campaigns', { tab: 'templates', template: String(r.id), saved: done.action });
  else if (done.action === 'delete-email-template') back = r13link(ctx, '/crm/campaigns', { tab: 'templates', saved: done.action });
  else if (['snapshot', 'send-campaign', 'freeze-mail', 'export-mail', 'mark-mailed', 'schedule-social'].includes(done.action) && q0.campaign_id) back = r13link(ctx, '/crm/campaigns', { preview: String(q0.campaign_id), saved: done.action });
  return r13finish(vm, done, done.action ? back : null, CAMPAIGN_DONE);
}, { cost: 'local' });

// ---------- Conversations > Manual Actions ----------
registerTool('crm/manual-actions', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const manager = can(ctx.req.auth, 'admin');
  const done = await r13perform(ctx, {
    'done': (b, s) => ma.finish(s, { ...b, outcome: 'done' }, { manager }),
    'skip': (b, s) => ma.finish(s, { ...b, outcome: 'skipped' }, { manager }),
  });
  const s = r13scope(ctx); const q0 = ctx.req.query;
  const status = ma.STATUSES.includes(q0.status) ? q0.status : 'open';
  const who = manager ? String(q0.who || 'mine') : 'mine';
  const items = await ma.listQueue(s, { manager, who, status });
  const n = await ma.counts(s, { manager });
  const members = manager ? await audit.members(s) : [];
  const vm = {
    state: 'ok', view: '../crm/manual-actions',
    head: { title: 'Manual Actions', tabs: [
      { label: 'Open', href: r13link(ctx, '/crm/manual-actions', { who }), active: status === 'open' },
      { label: 'Done', href: r13link(ctx, '/crm/manual-actions', { who, status: 'done' }), active: status === 'done' },
      { label: 'Skipped', href: r13link(ctx, '/crm/manual-actions', { who, status: 'skipped' }), active: status === 'skipped' },
    ], actions: [{ label: 'Workflows', href: r13link(ctx, '/crm/workflows') }] },
    kpis: [{ label: 'Mine open', value: n.mine }, { label: 'Mine overdue', value: n.overdue }, ...(manager ? [{ label: 'All open', value: n.total }, { label: 'Unassigned', value: n.unassigned }] : [])],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { items, status, who, manager, members, me: s.userId },
    tables: [{ title: 'Manual actions', columns: [{ key: 'id', label: 'ID' }, { key: 'kind', label: 'Kind' }, { key: 'contact_name', label: 'Contact' }, { key: 'assignee_name', label: 'Assignee' }, { key: 'due', label: 'Due' }, { key: 'status', label: 'Status' }, { key: 'script', label: 'Script' }],
      rows: items.map((i) => ({ id: i.id, kind: i.kind, contact_name: i.contact_name, assignee_name: i.assignee_name || '', due: new Date(i.due_at).toISOString(), status: i.status, script: i.script })), rowActions: false }],
  };
  return r13finish(vm, done, done.action ? r13link(ctx, '/crm/manual-actions', { who, saved: done.action }) : null, { done: 'Marked done.', skip: 'Skipped.' });
}, { cost: 'local' });

// ---------- Reporting > Audit Log (owner/admin) ----------
registerTool('crm/audit-log', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  if (!can(ctx.req.auth, 'admin')) return { state: 'empty', statusCode: 403, message: 'The audit log is for the workspace owner and admins.' };
  const s = r13scope(ctx); const q0 = ctx.req.query;
  if (q0.tab === 'exports') { // W1.6 D-A1-158: the files exported before
    const exports = await audit.listExports(s);
    return { state: 'ok', view: '../crm/audit-log', head: { title: 'Audit Log', tabs: [{ label: 'Log', href: r13link(ctx, '/crm/audit-log') }, { label: 'Exports', href: r13link(ctx, '/crm/audit-log', { tab: 'exports' }), active: true }], actions: [] },
      kpis: [{ label: 'Saved exports', value: exports.length }], source: { name: 'RankHub audit exports (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
      extra: { tab: 'exports', exports, filters: {}, types: [], typeLabels: {}, members: [], projects: [] } };
  }
  const res = await audit.listAudit(s, q0, { limit: q0.format === 'csv' ? 5000 : 500 });
  if (q0.format === 'csv') await audit.saveExport(s, q0, res.rows.length); // W1.6 D-A1-158: recorded in the export history; the file is rebuilt per viewer on download
  const keep = Object.entries({ project: String(ctx.project.id), type: res.filters.type, user: res.filters.user ?? '', project_filter: res.filters.project ?? '', from: res.filters.from, to: res.filters.to, search: res.filters.search }).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]);
  const vm = {
    state: 'ok', view: '../crm/audit-log',
    head: { title: 'Audit Log', tabs: [{ label: 'Log', href: r13link(ctx, '/crm/audit-log'), active: true }, { label: 'Exports', href: r13link(ctx, '/crm/audit-log', { tab: 'exports' }) }], actions: [{ label: 'Export CSV', href: `/crm/audit-log?${new URLSearchParams([...keep, ['format', 'csv'], ['table', '0']])}` }] },
    kpis: [{ label: 'Entries shown', value: res.rows.length }, { label: 'Matching', value: res.total }],
    source: { name: 'RankHub activity records (CRM activity + Job Log)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { filters: res.filters, types: audit.TYPES, typeLabels: audit.TYPE_LABELS, members: await audit.members(s), projects: (ctx.projects || []).map((p) => ({ id: p.id, name: p.name })), truncated: res.truncated },
    tables: [{ title: 'Audit log', columns: [{ key: 'at', label: 'When (UTC)' }, { key: 'user', label: 'User' }, { key: 'type', label: 'Type' }, { key: 'action', label: 'Action' }, { key: 'detail', label: 'Detail' }, { key: 'project', label: 'Project' }],
      rows: res.rows.map((r) => ({ at: new Date(r.at).toISOString(), user: r.user, type: audit.TYPE_LABELS[r.type] || r.type, action: r.action, detail: r.detail, project: r.project })), rowActions: false }],
  };
  return vm;
}, { cost: 'local' });

// ---------- Payments > Contracts ----------
const CONTRACT_DONE = { 'save-template': 'Contract template saved.', 'archive-template': 'Template updated.', 'create-contract': 'Contract prepared. Send it for signature or sign it on this device below.', 'sign': 'Signed. The completion certificate is ready.', 'void': 'Contract voided.',
  'send-contract': 'Contract sent for signature.', 'revoke-links': 'Signing links turned off.', 'save-doc-settings': 'Signing settings saved.', 'save-block': 'Block saved.',
  'add-contract-file': 'File attached.', 'remove-contract-file': 'File removed.', 'add-template-file': 'File attached to the template. Each new contract carries it.', 'remove-template-file': 'File removed from the template.', 'clone-template': 'Template copied. Edit the copy to change it.',
  'save-signers': 'Signers saved. Make their signing links when the contract is ready.', 'make-signer-links': 'Signing links made, one per signer. Nothing was sent.', 'share-template': 'Template copied to the other project.' }; // lane A
// W6.4 (flags default off): only a switched-on flag adds its key to the page data, so the data is unchanged while off.
const contractFlags = () => ({ ...(config.crm.docDeclinedList ? { docDeclinedList: true } : {}), ...(config.crm.docTemplateClone ? { docTemplateClone: true } : {}) });
// Lane A (flags default off): the page gains w64d only while one of its flags is on.
async function laneAContracts(s, ctx, tab, selected) {
  const on = { multi: config.crm.docMultiSigner === true, timeline: config.crm.docTimeline === true, share: config.crm.docTemplateShare === true };
  // A contract that already has signers keeps its Signers section even if the flag was turned off (the data decides).
  const kept = selected && !on.multi ? await sg.listSigners(s, selected.id) : [];
  if (!on.multi && !on.timeline && !on.share && !kept.length) return null;
  const out = { ...on, multi: on.multi || kept.length > 0, signers: [], events: [], projects: [] };
  if (selected && out.multi) out.signers = on.multi ? await sg.listSigners(s, selected.id) : kept;
  if (selected && on.timeline) out.events = await sg.contractTimeline(s, selected.id);
  if (tab === 'templates' && on.share) out.projects = (ctx.projects || []).filter((p) => Number(p.id) !== Number(s.projectId)).map((p) => ({ id: p.id, name: p.name }));
  return out;
}
registerTool('crm/contracts', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s0 = r13scope(ctx);
  if (!(await team.can(s0, 'documents.view'))) return team.denied('documents.view', 'Contracts');
  const req = ctx.req;
  const done = await r13perform(ctx, {
    'save-template': (b, s) => ct.saveTemplate(s, b), 'archive-template': (b, s) => ct.archiveTemplate(s, b),
    'create-contract': (b, s) => ct.createContract(s, b),
    'sign': (b, s) => ct.signContract(s, b, { ip: req.ip, userAgent: req.headers['user-agent'] || '' }),
    'void': (b, s) => ct.voidContract(s, b),
    // W6.3: send by email, text or link; turn links off; settings, library and template files are owner/admin; files on a contract need documents.edit
    'send-contract': (b, s) => cw.sendContract(s, b), 'revoke-links': (b, s) => cw.revokeLinks(s, b),
    'save-doc-settings': (b, s) => cw.saveSettings(s, b), 'save-block': (b, s) => cw.saveBlock(s, b),
    'add-contract-file': async (b, s) => { await team.requirePerm(s, 'documents.edit', 'Attaching a file to a contract'); return cw.addFile(s, { ...b, template_id: undefined }); },
    'remove-contract-file': async (b, s) => { await team.requirePerm(s, 'documents.edit', 'Removing a file from a contract'); return cw.removeFile(s, { ...b, expect: 'contract' }); },
    'add-template-file': (b, s) => cw.addFile(s, { ...b, contract_id: undefined }),
    'remove-template-file': (b, s) => cw.removeFile(s, { ...b, expect: 'template' }),
    'clone-template': (b, s) => ct.cloneTemplate(s, b), // W6.4 D-A1-149 (flag docTemplateClone)
    // lane A (each 404 while its flag is off): D-A1-144 signers and their links (documents.edit, checked inside), D-A1-149 share a template (owner/admin)
    'save-signers': (b, s) => sg.saveSigners(s, b), 'make-signer-links': (b, s) => sg.makeSignerLinks(s, b), 'share-template': (b, s) => sg.shareTemplate(s, b),
  }, { admin: new Set(['save-template', 'archive-template', 'void', 'save-doc-settings', 'save-block', 'add-template-file', 'remove-template-file', 'clone-template', 'share-template']) });
  const s = r13scope(ctx); const q0 = req.query;
  const tab = ['templates', 'library', 'settings'].includes(q0.tab) ? q0.tab : 'contracts';
  let selected = null; let cert = null;
  if (q0.contract) {
    try { selected = await ct.readContract(s, q0.contract); if (selected.status === 'signed') cert = await ct.certificate(s, selected.id); } catch (e) { if (!e.crm) throw e; }
    if (selected) { const { signature_png: png, signer_ip_hash: _ip, ...rest } = selected; selected = { ...rest, has_signature: !!png }; }
  }
  const contracts = await ct.listContracts(s);
  const templates = await ct.listTemplates(s, { includeArchived: tab === 'templates' });
  const contacts = await q('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY name LIMIT 300', [s.workspaceId, s.projectId]);
  // W6.3: what the new panels read. Links never include a token (only its last six characters).
  const w63 = { settings: await cw.getSettings(s), blocks: tab === 'library' || tab === 'templates' ? await cw.listBlocks(s, { archived: tab === 'library' }) : [], vars: cw.VARS, builtin: cw.BUILTIN, links: [], files: [], templateFiles: [], team: tab === 'settings' ? await teamChoices(s) : [], deals: [] };
  if (selected) { w63.links = await cw.listLinks(s, selected.id); w63.files = await cw.listFiles(s, 'contract', selected.id); }
  if (tab === 'templates' && /^\d+$/.test(String(q0.edit || ''))) w63.templateFiles = await cw.listFiles(s, 'template', q0.edit);
  if (tab === 'contracts') w63.deals = await q('SELECT o.id, o.title, c.name AS contact_name FROM crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL ORDER BY o.id DESC LIMIT 200', [s.workspaceId, s.projectId]);
  const vm = {
    state: 'ok', view: '../crm/contracts',
    head: { title: 'Contracts', tabs: [
      { label: 'Contracts', href: r13link(ctx, '/crm/contracts'), active: tab === 'contracts' },
      { label: 'Templates', href: r13link(ctx, '/crm/contracts', { tab: 'templates' }), active: tab === 'templates' },
      { label: 'Library', href: r13link(ctx, '/crm/contracts', { tab: 'library' }), active: tab === 'library' },
      { label: 'Settings', href: r13link(ctx, '/crm/contracts', { tab: 'settings' }), active: tab === 'settings' },
    ], actions: [] },
    kpis: [{ label: 'Contracts', value: contracts.length }, { label: 'Signed', value: contracts.filter((k) => k.status === 'signed').length }, { label: 'Templates', value: templates.filter((t) => !t.archived_at).length }],
    source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { ...contractFlags(), ...(await laneAContracts(s, ctx, tab, selected).then((w) => (w ? { w64d: w } : {}))), tab, contracts, templates, contacts, selected, cert, canManage: can(req.auth, 'admin'), canEdit: await team.can(s, 'documents.edit'), w63, sample: ct.SAMPLE, editing: /^\d+$/.test(String(q0.edit || '')) ? Number(q0.edit) : null },
  };
  const r = done.result || {};
  let back = r13link(ctx, '/crm/contracts', { saved: String(done.action || '') });
  if (['save-template', 'archive-template'].includes(done.action)) back = r13link(ctx, '/crm/contracts', { tab: 'templates', saved: done.action });
  else if (['save-doc-settings'].includes(done.action)) back = r13link(ctx, '/crm/contracts', { tab: 'settings', saved: done.action });
  else if (['save-block'].includes(done.action)) back = r13link(ctx, '/crm/contracts', { tab: 'library', saved: done.action });
  else if (['add-template-file', 'remove-template-file'].includes(done.action)) back = r13link(ctx, '/crm/contracts', { tab: 'templates', ...(q0.template_id ? { edit: String(q0.template_id) } : {}), saved: done.action });
  else if (done.action === 'make-signer-links') back = null; // lane A: the links are shown once, on this answer
  else if (done.action === 'share-template') back = r13link(ctx, '/crm/contracts', { tab: 'templates', saved: done.action });
  else if (done.action === 'save-signers' && r.contract_id) back = r13link(ctx, '/crm/contracts', { contract: String(r.contract_id), saved: done.action });
  else if (['send-contract', 'revoke-links', 'add-contract-file', 'remove-contract-file'].includes(done.action) && (q0.contract_id || r.contract_id)) back = (done.action === 'send-contract' && r.link) ? null : r13link(ctx, '/crm/contracts', { contract: String(q0.contract_id || r.contract_id), saved: done.action }); // a made link is shown once, on this answer
  else if (['create-contract', 'sign', 'void'].includes(done.action) && r.id) back = r13link(ctx, '/crm/contracts', { contract: String(r.id), saved: done.action });
  return r13finish(vm, done, done.action ? back : null, CONTRACT_DONE);
}, { cost: 'local' });
// ---- end r13-crm ----
