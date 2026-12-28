// G-14 (2026-12-27): handlers for the five catalog entries that shipped without one —
// crm/notifications, crm/email-settings, crm/lsa, field/agents, field/flows.
// Each surface already had a real page and a real store (the standalone routes in
// src/routes/communication.js and src/routes/lsa.js, the Agent Library plugin and the
// Flows plugin); only the tool registry had no handler, so run_tool / MCP answered
// with the placeholder. These handlers call the SAME stores with the SAME gates as
// those pages — no second lane, no invented data.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q, one, getPool } from '../db.js';
import { config } from '../config.js';
import * as notes from '../crm/notifications.js';
import { emailStatus, saveEmailSettings, checkSenderDns, inboundAddress } from '../crm/email-out.js';
import { startEmailIn, EMAIL_IN_JOB } from '../crm/email-in.js';
import { localDayStart } from '../crm/comm-rules.js';
import { isConfigured as smtpReady } from '../integrations/mail.js';
import { lsaSettings, saveLsaSettings, gmailState, gmailGranted, dropGmailGrant, failedLsaLeads, queueLsaSyncNow, SYNC_MINUTES } from '../crm/lsa.js';
import { createAgentLibraryStore } from '../agents/library.js';
import { createFlowStore } from '../flows/flow-store.js';

const src = (name) => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = { state: 'empty', message: 'Create a project first.' };
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const denied = (msg) => ({ state: 'error', message: msg, statusCode: 403 });

// ---------- crm/notifications (store: src/crm/notifications.js; page: GET /crm/notifications) ----------
registerTool('crm/notifications', async (ctx) => {
  if (!ctx.project) return noProject;
  const b = ctx.req.query;
  const me = { workspaceId: ctx.workspace.id, userId: ctx.user.id };
  const vm = { state: 'ok', source: src('RankHub notifications (own records)'), extra: {} };
  if (ctx.req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'mark-read': () => notes.markRead(me, { id: b.id }),
      'mark-all': () => notes.markRead(me, { all: true }),
      'save-prefs': () => notes.savePrefs(me, b),
      'channel-off': () => notes.setChannelAll(me, String(b.channel || ''), false),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else {
      try { vm.extra.result = await actions[action](); vm.flash = { 'mark-read': 'Marked read.', 'mark-all': 'All marked read.', 'save-prefs': 'Saved.', 'channel-off': 'That channel is off for every kind.' }[action]; }
      catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const filter = b.filter === 'unread' ? 'unread' : 'all';
  const items = await notes.listNotifications(me, { unreadOnly: filter === 'unread', limit: 100 });
  const unread = await notes.unreadCount(me);
  vm.extra = { ...vm.extra, filter, items, unread, prefs: await notes.getPrefs(me), labels: notes.KIND_LABELS, smtp: smtpReady() };
  vm.kpis = [{ label: 'Unread', value: unread }, { label: 'Shown', value: items.length }];
  vm.tables = [{ title: 'Notifications', columns: [{ key: 'kind', label: 'Kind' }, { key: 'title', label: 'Title' }, { key: 'project_name', label: 'Project' }, { key: 'created_at', label: 'When', kind: 'datetime' }], rows: items }];
  vm.head = { title: 'Notifications', tabs: [], actions: [{ label: 'Email settings', href: `/crm/email-settings?project=${ctx.project.id}` }] };
  return vm;
}, { cost: 'local' });

// ---------- crm/email-settings (store: src/crm/email-out.js; page: GET /crm/email-settings) ----------
registerTool('crm/email-settings', async (ctx) => {
  if (!ctx.project) return noProject;
  const b = ctx.req.query;
  const wid = ctx.workspace.id;
  const vm = { state: 'ok', source: src('RankHub settings + public DNS'), extra: {} };
  if (ctx.req.method === 'POST') {
    const action = String(b.action || '');
    const scope = { workspaceId: wid, projectId: ctx.project.id, userId: ctx.user.id };
    try {
      if (!['save-email-settings', 'check-dns', 'poll-now'].includes(action)) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
      else if (action !== 'check-dns' && !can(ctx.req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can change email settings.'; }
      else if (action === 'save-email-settings') { vm.extra.result = await saveEmailSettings(scope, { ...b, outbound_email: b.outbound_email ?? '0', track_opens: b.track_opens ?? '0' }); vm.flash = 'Email settings saved.'; }
      else if (action === 'check-dns') { vm.extra.result = await checkSenderDns(wid); vm.flash = 'DNS checked.'; }
      else { vm.extra.result = { job_id: await startEmailIn(), configured: !!(config.imap?.host && config.imap?.user && config.imap?.pass) }; vm.flash = 'Mailbox check queued. Refresh in a minute.'; }
    } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
  }
  const st = await emailStatus(wid);
  const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email' AND status IN ('sending','sent') AND sent_at>=?", [wid, localDayStart(new Date(), st.settings.quiet_tz).toISOString().slice(0, 23).replace('T', ' ')]);
  const lastPoll = st.imap ? await one('SELECT state, updated_at, last_error FROM jobs WHERE type=? AND (workspace_id=? OR workspace_id IS NULL) ORDER BY id DESC LIMIT 1', [EMAIL_IN_JOB, wid]) : null; // the email-in job is enqueued globally (workspace_id NULL) or per workspace
  const { dns_result: _drop, ...settings } = st.settings;
  vm.extra = { ...vm.extra, on: st.on, reason: st.reason, smtp: st.smtp, imap: st.imap, settings, sentToday: Number(sent?.n || 0), inbound: inboundAddress(st.settings), defaultFrom: config.smtp.from || config.smtp.user || '', lastPoll, canManage: can(ctx.req.auth, 'admin') };
  vm.kpis = [{ label: 'Sending', value: st.on ? 'On' : 'Off' }, { label: 'Sent today', value: vm.extra.sentToday }, { label: 'Mailbox polling', value: st.imap ? 'Connected' : 'Not connected' }];
  vm.head = { title: 'Email settings', tabs: [], actions: [{ label: 'Notifications', href: `/crm/notifications?project=${ctx.project.id}` }] };
  return vm;
}, { cost: 'local' });

// ---------- crm/lsa (store: src/crm/lsa.js; page: GET /crm/lsa, owner/admin only there too) ----------
registerTool('crm/lsa', async (ctx) => {
  if (!ctx.project) return noProject;
  if (!can(ctx.req.auth, 'admin')) return denied('Only an owner or admin can import Google LSA leads.');
  const b = ctx.req.query;
  const s = scopeOf(ctx);
  const vm = { state: 'ok', source: src('Google Local Services lead emails (own records)'), extra: {} };
  if (ctx.req.method === 'POST') {
    const action = String(b.action || '');
    try {
      if (action === 'save-settings') { vm.extra.result = await saveLsaSettings(s, b); vm.flash = 'Saved.'; }
      else if (action === 'sync-now') { vm.extra.result = await queueLsaSyncNow(s); vm.flash = 'Gmail check queued. New leads show up within a minute.'; }
      else if (action === 'disconnect-gmail') { vm.extra.result = await dropGmailGrant(ctx.workspace.id); vm.flash = 'Gmail disconnected. RankHub no longer reads the mailbox.'; }
      else { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
  }
  const imported = await one('SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM crm_lsa_leads WHERE workspace_id=? AND project_id=? AND failed_reason IS NULL', [ctx.workspace.id, ctx.project.id]);
  const recent = await q('SELECT id, kind, lead_id, lsa_customer_id, via, received_at, created_at FROM crm_lsa_leads WHERE workspace_id=? AND project_id=? AND failed_reason IS NULL ORDER BY id DESC LIMIT 50', [ctx.workspace.id, ctx.project.id]);
  vm.extra = { ...vm.extra, settings: await lsaSettings(ctx.workspace.id, ctx.project.id), gmail: await gmailState(ctx.workspace.id), granted: await gmailGranted(ctx.workspace.id), failed: await failedLsaLeads(s), syncMinutes: SYNC_MINUTES, imported: Number(imported?.n || 0), lastImportAt: imported?.last_at || null };
  vm.kpis = [{ label: 'Leads imported', value: vm.extra.imported }, { label: 'Sync', value: vm.extra.settings.enabled ? `On (every ${SYNC_MINUTES} min)` : 'Off' }, { label: 'Failed imports', value: vm.extra.failed.length }];
  vm.tables = [{ title: 'Recent LSA leads', columns: [{ key: 'kind', label: 'Kind' }, { key: 'lead_id', label: 'Lead' }, { key: 'lsa_customer_id', label: 'LSA account' }, { key: 'via', label: 'Via' }, { key: 'received_at', label: 'Received', kind: 'datetime' }, { key: 'created_at', label: 'Imported', kind: 'datetime' }], rows: recent }];
  vm.head = { title: 'Google LSA leads', tabs: [], actions: [{ label: 'LSA deals', href: `/crm/opportunities?project=${ctx.project.id}&source=lsa` }] };
  return vm;
}, { cost: 'local' });

// ---------- field/agents (store: src/agents/library.js; page: /agents, Agent Library plugin) ----------
registerTool('field/agents', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const store = createAgentLibraryStore({ pool: getPool() });
  const packages = await store.listPackages(s, { includeRetired: true });
  const hires = await store.listHires(s);
  const vm = { state: 'ok', source: src('own agent packages'), extra: { packages, hires } };
  vm.kpis = [{ label: 'Agent packages', value: packages.length }, { label: 'Hired into this project', value: hires.length }, { label: 'Retired', value: packages.filter((p) => p.status === 'retired').length }];
  vm.tables = [
    { title: 'Agent packages', columns: [{ key: 'name', label: 'Name' }, { key: 'role', label: 'Role' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status' }, { key: 'version_num', label: 'Version', kind: 'int' }], rows: packages },
    { title: 'Hires in this project', columns: [{ key: 'package_id', label: 'Package', kind: 'int' }, { key: 'package_version', label: 'Version', kind: 'int' }, { key: 'status', label: 'Status' }, { key: 'created_at', label: 'Hired', kind: 'datetime' }], rows: hires },
  ];
  vm.head = { title: 'Agent Library', tabs: [], actions: [{ label: 'Open the Agent Library', href: '/agents' }] };
  return vm;
}, { cost: 'local' });

// ---------- field/flows (store: src/flows/flow-store.js; page: /flows, Flows plugin) ----------
registerTool('field/flows', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const store = createFlowStore({ pool: getPool() });
  const flows = await store.listWorkflows(s);
  let runs = [];
  for (const f of flows.slice(0, 20)) runs.push(...(await store.listExecutions(s, f.id, 10)));
  runs = runs.sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 25);
  const approvals = await store.listPendingApprovals(s);
  const vm = { state: 'ok', source: src('own workflow records'), extra: { flows, runs, approvals } };
  vm.kpis = [{ label: 'Flows', value: flows.length }, { label: 'Active', value: flows.filter((f) => f.status === 'active').length }, { label: 'Runs shown', value: runs.length }, { label: 'Approvals waiting', value: approvals.length }];
  vm.tables = [
    { title: 'Flows', columns: [{ key: 'name', label: 'Name' }, { key: 'status', label: 'Status' }, { key: 'trigger_kind', label: 'Trigger' }, { key: 'version_num', label: 'Version', kind: 'int' }, { key: 'updated_at', label: 'Updated', kind: 'datetime' }], rows: flows },
    { title: 'Recent runs', columns: [{ key: 'workflow_id', label: 'Flow', kind: 'int' }, { key: 'status', label: 'Status' }, { key: 'trigger_source', label: 'Source' }, { key: 'duration_ms', label: 'Duration (ms)', kind: 'int' }, { key: 'created_at', label: 'Ran', kind: 'datetime' }], rows: runs },
  ];
  vm.head = { title: 'Flows', tabs: [], actions: [{ label: 'Open Flows', href: '/flows' }] };
  return vm;
}, { cost: 'local' });
