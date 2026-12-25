// GHL parity W2.2 (migration 355). Three pages, all reachable through run_tool / the API and MCP the same way as the page buttons:
//   crm/email-delivery   your own sending providers (custom SMTP, Mailgun behind CRM_MAILGUN), their order, the unsubscribe page style,
//                        a test email to yourself, the risk check, the scheduled address re-check
//   crm/email-sequences  plain-text sequences that stop when the contact replies, enrolments
//   crm/email-library    nested folders for templates, campaigns and sequences, HTML import, template sharing
// Every write is owner/admin. Nothing here mails a customer: a test email goes only to the signed-in person, and sequences send through
// the same gates as every other email (the outbound switch, consent, quiet hours, the provider chain).
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { emailSettings } from '../crm/email-out.js';
import * as prov from '../crm/email-providers.js';
import * as w22 from '../crm/email-w22.js';
import * as lib from '../crm/email-library-w22.js';
import * as seq from '../crm/sequences.js';
import { healthRow } from '../crm/email-health.js';
import { listCampaigns } from '../crm/messaging.js';
import { listTemplates, listStarters, addStarterTemplate, CATEGORIES } from '../crm/email-templates.js';
import { contactOwnSql } from '../field/job-access.js';
import { UNSUB_MODES, MAX_SEQUENCE_STEPS, FOLDER_KINDS, IMPORT_SOURCES, SMTP_PORTS, MAX_PROVIDERS } from '../crm/email-rules-w22.js';
import { config } from '../config.js';

const link = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const source = { name: 'RankHub CRM (own records)', cost: 0 };
const nav = (ctx, base, tabs, active) => tabs.map(([key, label]) => ({ label, href: link(ctx, base, key === tabs[0][0] ? {} : { tab: key }), active: key === active }));

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  if (!actions[action]) return { statusCode: 400, error: 'Unknown action' };
  if (!can(req.auth, 'admin')) return { action, statusCode: 403, error: 'Only an owner or admin can change this.' };
  try { return { action, result: await actions[action](req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, statusCode: e.statusCode, error: e.message }; if (e instanceof SyntaxError) return { action, statusCode: 400, error: 'Invalid JSON' }; throw e; }
}
function finish(vm, done, back, labels) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = labels[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
// A source picked on a form ("campaign:12", "template:3", "snippet:7") becomes the id field the content reader wants.
function pickSource(b) {
  const m = /^(campaign|template|snippet):(\d{1,12})$/.exec(String(b.source || ''));
  return m ? { [`${m[1]}_id`]: m[2] } : b;
}

// ---------------------------------------------------------------- Email delivery
const DELIVERY_DONE = {
  'save-provider': 'Provider saved. Press Test to send a message to yourself through it.', 'delete-provider': 'Provider removed.', 'reorder-providers': 'Order saved. The first one is tried first.',
  'test-provider': 'Test email sent to your own address. Check your inbox.', 'save-unsub': 'Unsubscribe page saved.', 'save-reverify': 'Saved.',
  'send-test': 'Test email sent to your own address.', 'risk-check': 'Risk check done.',
};
registerTool('crm/email-delivery', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const s = scopeOf(ctx);
  const isRisk = String(req.query.action || '') === 'risk-check' || String(req.query.read_action || '') === 'risk-check'; // a GET keeps only declared read actions (meta.readActions)
  const done = isRisk ? {} : await perform(ctx, {
    'save-provider': (b, sc) => prov.saveProvider(sc, b), 'delete-provider': (b, sc) => prov.deleteProvider(sc, b), 'reorder-providers': (b, sc) => prov.reorderProviders(sc, b),
    'test-provider': (b, sc) => w22.testProvider(sc, b), 'save-unsub': (b, sc) => w22.saveUnsubSettings(sc, b), 'save-reverify': (b, sc) => w22.saveReverify(sc, b),
    'send-test': (b, sc) => w22.sendTestEmail(sc, pickSource(b)),
  });
  let risk = null;
  const q0 = req.query;
  if (isRisk) { // a read: any signed-in person may check a draft, by page or by API
    try { risk = await w22.riskCheck(s, pickSource(q0)); done.action = 'risk-check'; done.result = risk; }
    catch (e) { if (!e.crm) throw e; done.action = 'risk-check'; done.statusCode = e.statusCode; done.error = e.message; }
  }
  const tab = ['unsubscribe', 'test', 'recheck'].includes(q0.tab) ? q0.tab : 'providers';
  const [providers, settings, health] = await Promise.all([prov.listProviders(s), emailSettings(ctx.workspace.id), healthRow(ctx.workspace.id)]);
  const extra = { tab, providers, mailgunOn: prov.mailgunOn(), canManage: can(req.auth, 'admin'), ports: SMTP_PORTS, maxProviders: MAX_PROVIDERS, serverSmtp: !!(config.smtp.host && config.smtp.user && config.smtp.pass), unsub: { mode: settings.unsub_mode || 'two_step', text: settings.unsub_text || '', redirect: settings.unsub_redirect || '' }, unsubModes: UNSUB_MODES, reverify: { days: Number(health.reverify_days || 0), last: health.last_reverify_at || null }, risk };
  if (tab === 'test') {
    extra.campaigns = (await listCampaigns(s)).filter((k) => k.channel === 'email').slice(0, 50).map((k) => ({ id: Number(k.id), name: k.name }));
    extra.templates = (await listTemplates(s)).slice(0, 100).map((t) => ({ id: Number(t.id), name: t.name }));
  }
  const vm = {
    state: 'ok', view: 'crm-email-delivery',
    head: { title: 'Email delivery', tabs: nav(ctx, '/crm/email-delivery', [['providers', 'Sending providers'], ['unsubscribe', 'Unsubscribe page'], ['test', 'Test and risk check'], ['recheck', 'Address re-check']], tab), actions: [{ label: 'Email settings', href: `/crm/email-settings?project=${ctx.project.id}` }, { label: 'Deliverability', href: `/crm/email-health?project=${ctx.project.id}` }] },
    kpis: [{ label: 'Own providers', value: providers.length }, { label: 'Server mailbox', value: extra.serverSmtp ? 'set' : 'none' }, { label: 'Unsubscribe style', value: UNSUB_MODES[extra.unsub.mode].split(' (')[0] }],
    source, extra,
  };
  const back = done.action && !done.statusCode && done.action !== 'risk-check' ? link(ctx, '/crm/email-delivery', { tab: ['save-unsub'].includes(done.action) ? 'unsubscribe' : ['send-test'].includes(done.action) ? 'test' : done.action === 'save-reverify' ? 'recheck' : 'providers', saved: done.action }) : null;
  return finish(vm, done, back, DELIVERY_DONE);
}, { cost: 'local', readActions: ['risk-check'] });

// ---------------------------------------------------------------- Email sequences
const SEQ_DONE = { 'save-sequence': 'Sequence saved. It starts paused: turn it on when you are ready.', 'set-sequence-status': 'Sequence updated.', 'delete-sequence': 'Sequence deleted. Anyone still in it was stopped.', 'enroll': 'Enrolment done.', 'stop-enrollment': 'Removed from the sequence.' };
// The editor posts step_1_subject, step_1_body, step_1_delay ... ; the API posts steps as a list.
function stepsFrom(b) {
  if (b.steps !== undefined) return b;
  const steps = [];
  for (let i = 1; i <= MAX_SEQUENCE_STEPS; i++) {
    const subject = String(b[`step_${i}_subject`] ?? '').trim(); const body = String(b[`step_${i}_body`] ?? '').trim();
    if (!subject && !body) continue;
    steps.push({ subject, body, delay_days: b[`step_${i}_delay`] });
  }
  return { ...b, steps };
}
registerTool('crm/email-sequences', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const req = ctx.req; const q0 = req.query;
  const done = await perform(ctx, {
    'save-sequence': (b, sc) => seq.saveSequence(sc, stepsFrom(b)), 'set-sequence-status': (b, sc) => seq.setSequenceStatus(sc, b), 'delete-sequence': (b, sc) => seq.deleteSequence(sc, b),
    'enroll': (b, sc) => seq.enroll(sc, b), 'stop-enrollment': (b, sc) => seq.stopEnrollment(sc, b),
  });
  const sequences = await seq.listSequences(s, { folder: q0.folder ? String(q0.folder) : '' });
  const open = /^\d+$/.test(String(q0.sequence || '')) ? sequences.find((x) => x.id === Number(q0.sequence)) || null : null;
  const editing = /^\d+$/.test(String(q0.edit || '')) ? sequences.find((x) => x.id === Number(q0.edit)) || null : null;
  const enrollments = await seq.listEnrollments(s, { sequence_id: open ? open.id : '', state: String(q0.state || '') });
  let found = [];
  if (open && q0.find) { // a short list of contacts to enrol, limited to the ones this login may see
    const own = await contactOwnSql(s, 'c'); const like = `%${String(q0.find).slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    found = await q(`SELECT c.id, c.name, c.email FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.email<>'' AND (c.name LIKE ? OR c.email LIKE ?)${own.sql} ORDER BY c.name LIMIT 30`, [s.workspaceId, s.projectId, like, like, ...own.args]);
  }
  const folders = await lib.listFolders(s, { kind: 'sequence' });
  const vm = {
    state: 'ok', view: 'crm-email-sequences',
    head: { title: 'Email sequences', tabs: [], actions: [{ label: '+ New sequence', href: link(ctx, '/crm/email-sequences', { edit: 'new' }), primary: true }, { label: 'Email library', href: link(ctx, '/crm/email-library', { kind: 'sequence' }) }] },
    kpis: [{ label: 'Sequences', value: sequences.length }, { label: 'People in a sequence', value: sequences.reduce((a, x) => a + x.active, 0) }, { label: 'Stopped by a reply', value: sequences.reduce((a, x) => a + x.replied, 0) }],
    source, extra: { sequences, open, editing, newOne: q0.edit === 'new', enrollments, found, find: String(q0.find || ''), folders: folders.tree, canManage: can(req.auth, 'admin'), maxSteps: MAX_SEQUENCE_STEPS },
  };
  const back = done.action && !done.statusCode ? link(ctx, '/crm/email-sequences', { ...(['enroll', 'stop-enrollment'].includes(done.action) && q0.sequence_id ? { sequence: String(q0.sequence_id) } : {}), saved: done.action }) : null;
  return finish(vm, done, back, SEQ_DONE);
}, { cost: 'local' });

// ---------------------------------------------------------------- Email library
const LIB_DONE = { 'save-folder': 'Folder saved.', 'delete-folder': 'Folder deleted. What was inside moved up one level.', 'move-item': 'Moved.', 'import-html': 'Imported. Open it in the template editor to adjust it.', 'create-share': 'Share link made. Copy it now.', 'revoke-share': 'Share link withdrawn.', 'accept-share': 'Template added to this project.', 'push-template': 'Copied to the chosen projects.', 'add-starter': 'Template added. It is a copy you can edit. Nothing was sent.' };
registerTool('crm/email-library', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = scopeOf(ctx); const req = ctx.req; const q0 = req.query;
  const done = await perform(ctx, {
    'save-folder': (b, sc) => lib.saveFolder(sc, b), 'delete-folder': (b, sc) => lib.deleteFolder(sc, b), 'move-item': (b, sc) => lib.moveItem(sc, b),
    'import-html': (b, sc) => lib.importHtml(sc, b), 'create-share': (b, sc) => lib.createShare(sc, b), 'revoke-share': (b, sc) => lib.revokeShare(sc, b),
    'accept-share': (b, sc) => lib.acceptShare(sc, b), 'push-template': (b, sc) => lib.pushTemplate(sc, b),
    'add-starter': (b, sc) => addStarterTemplate(sc, b), // RX-w5-29: copy one of the 11 starters. Nothing is sent.
  });
  const kind = FOLDER_KINDS.includes(q0.kind) ? q0.kind : 'template';
  const tab = ['import', 'share'].includes(q0.tab) ? q0.tab : 'folders';
  const extra = { tab, kind, kinds: FOLDER_KINDS, canManage: can(req.auth, 'admin'), sources: IMPORT_SOURCES, shareToken: String(q0.share || '').slice(0, 120) };
  if (tab === 'folders') {
    extra.folders = await lib.listFolders(s, { kind, folder_id: q0.folder || '' });
    extra.items = await lib.listItems(s, { kind, folder_id: q0.folder ? String(q0.folder) : '' });
    // RX-w5-28 / RX-w5-29: category decides which composer offers a template. The 11 starters are copied with Add template.
    if (kind === 'template') {
      const category = CATEGORIES.includes(String(q0.category || '')) ? String(q0.category) : '';
      const templates = await listTemplates(s, { category });
      extra.category = category;
      extra.categories = CATEGORIES;
      extra.starters = listStarters().filter((t) => !category || t.category === category);
      extra.templates = templates.slice(0, 200).map((t) => ({ id: Number(t.id), name: t.name, category: t.category || '', subject: t.subject || '' }));
    }
  } else if (tab === 'import') {
    extra.templateFolders = (await lib.listFolders(s, { kind: 'template' })).tree;
  } else {
    extra.templates = (await listTemplates(s)).slice(0, 200).map((t) => ({ id: Number(t.id), name: t.name }));
    extra.shares = await lib.listShares(s);
    extra.projects = (await q('SELECT id, name FROM projects WHERE workspace_id=? ORDER BY name LIMIT 50', [s.workspaceId])).filter((p) => Number(p.id) !== s.projectId);
    if (extra.shareToken) extra.shareInfo = await lib.shareInfo(extra.shareToken.split('/').pop());
  }
  const vm = {
    state: 'ok', view: 'crm-email-library',
    head: { title: 'Email library', tabs: nav(ctx, '/crm/email-library', [['folders', 'Folders'], ['import', 'Import HTML'], ['share', 'Share templates']], tab), actions: [] },
    kpis: [], source, extra,
  };
  const r = done.result || {};
  const back = done.action && !done.statusCode && done.action !== 'create-share' ? link(ctx, '/crm/email-library', { tab: ['import-html'].includes(done.action) ? 'import' : ['create-share', 'revoke-share', 'accept-share', 'push-template'].includes(done.action) ? 'share' : 'folders', ...(q0.kind ? { kind: String(q0.kind) } : {}), saved: done.action }) : null;
  return finish(vm, done, back, LIB_DONE);
}, { cost: 'local' });
