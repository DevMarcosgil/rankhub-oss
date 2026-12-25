// src/routes/lsa.js: Google Local Services leads, owner/admin only (lsa-leads-2026-10-06).
//   GET  /crm/lsa?project=N   settings (on/off, LSA Customer IDs, Gmail status) and the manual import form
//   POST /crm/lsa             action = save-settings | preview | import | sync-now | disconnect-gmail (CSRF checked by
//                             src/security.js). disconnect-gmail drops the stored Gmail grant; it never calls Google /revoke.
// preview changes nothing and shows counts (new, duplicates, by kind); import runs the same parse again server side and
// imports through src/crm/lsa.js upsertLsaLead (skipAutomations: nothing is sent, no workflow starts).
import { q, one } from '../db.js';
import { can, wantsJson } from '../security.js';
import { findToolkit } from '../ia.js';
import { parseImportInput } from '../crm/lsa-parse.js';
import { lsaSettings, saveLsaSettings, gmailState, gmailGranted, dropGmailGrant, workspaceWantsGmail, failedLsaLeads, previewLsaLeads, importLsaLeads, queueLsaSyncNow, SYNC_MINUTES } from '../crm/lsa.js';

const MAX_INPUT = 900 * 1024;
const KIND_LABELS = { phone: 'Calls', message: 'Messages', message_reply: 'Follow-up messages', booking: 'Bookings' };

async function pageBase(req) {
  const projects = await q('SELECT id, name, domain, location_code, location_name FROM projects WHERE workspace_id=? ORDER BY id', [req.auth.workspace.id]);
  const wanted = Number(req.query.project || req.body?.project || req.cookies?.rh_project || 0);
  const project = projects.find((p) => p.id === wanted) || projects[0] || null;
  return { title: 'Google LSA leads', auth: req.auth, projects, project, embed: false, toolkit: findToolkit('crm'), tool: { slug: 'lsa', title: 'Google LSA leads', source: 'Google Local Services lead emails' }, query: req.query };
}
const scopeOf = (req, project) => ({ workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role });

export default async function lsaRoutes(app) {
  const guard = async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    if (!can(req.auth, 'admin')) return reply.code(403).send({ error: 'permission_denied', message: 'Only an owner or admin can import Google LSA leads.' });
  };
  const render = async (req, reply, extra = {}, status = 200) => {
    const base = await pageBase(req);
    if (!base.project) return reply.redirect('/onboarding');
    const settings = await lsaSettings(req.auth.workspace.id, base.project.id);
    const gmail = await gmailState(req.auth.workspace.id);
    const imported = await one('SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM crm_lsa_leads WHERE workspace_id=? AND project_id=? AND failed_reason IS NULL', [req.auth.workspace.id, base.project.id]);
    const failed = await failedLsaLeads({ workspaceId: req.auth.workspace.id, projectId: base.project.id });
    const granted = await gmailGranted(req.auth.workspace.id);
    const anyOn = await workspaceWantsGmail(req.auth.workspace.id);
    const pq = `?project=${base.project.id}`;
    const vm = { state: 'ok', flash: extra.flash || null, error: extra.error || null, source: { name: 'Google Local Services lead emails (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
      head: { title: 'Google LSA leads', tabs: [], actions: [{ label: 'LSA deals', href: `/crm/opportunities${pq}&source=lsa` }, { label: 'LSA contacts', href: `/crm/contacts${pq}&tag=lsa` }] },
      extra: { settings, gmail, granted, anyOn, failed, syncMinutes: SYNC_MINUTES, imported: Number(imported?.n || 0), lastImportAt: imported?.last_at || null, preview: extra.preview || null, input: extra.input || '', kindLabels: KIND_LABELS, connectHref: `/connect/google?next=${encodeURIComponent(`/crm/lsa${pq}`)}`, result: extra.result || null } };
    return reply.code(status).page('crm/lsa.ejs', { ...base, vm });
  };

  app.get('/crm/lsa', { preHandler: guard, config: { permission: 'admin' } }, async (req, reply) => {
    const flash = req.query.saved === 'settings' ? 'Saved.' : req.query.saved === 'sync' ? 'Gmail check queued. New leads show up within a minute.' : req.query.saved === 'gmail-off' ? 'Gmail disconnected. RankHub no longer reads the mailbox.' : req.query.connected ? 'Google connected.' : null;
    if (wantsJson(req)) {
      const base = await pageBase(req);
      if (!base.project) return reply.code(404).send({ error: 'Project not found' });
      return { settings: await lsaSettings(req.auth.workspace.id, base.project.id), gmail: await gmailState(req.auth.workspace.id) };
    }
    return render(req, reply, { flash });
  });

  app.post('/crm/lsa', { preHandler: guard, config: { permission: 'admin' } }, async (req, reply) => {
    const b = req.body || {};
    const action = String(b.action || '');
    const base = await pageBase(req);
    if (!base.project) return reply.code(404).send({ error: 'Project not found' });
    const scope = scopeOf(req, base.project);
    const pq = `project=${base.project.id}`;
    try {
      if (action === 'save-settings') {
        const r = await saveLsaSettings(scope, { enabled: b.enabled ?? '0', customer_ids: b.customer_ids });
        if (wantsJson(req)) return { result: r };
        return reply.redirect(`/crm/lsa?${pq}&saved=settings`, 303);
      }
      if (action === 'disconnect-gmail') {
        const dropped = await dropGmailGrant(scope.workspaceId);
        if (wantsJson(req)) return { result: { dropped } };
        return reply.redirect(`/crm/lsa?${pq}&saved=gmail-off`, 303);
      }
      if (action === 'sync-now') {
        if (await gmailState(scope.workspaceId) !== 'ready') return render(req, reply, { error: 'Connect Gmail first: the Google connection does not have read access to Gmail yet.' }, 409);
        const job = await queueLsaSyncNow(scope);
        if (wantsJson(req)) return { job };
        return reply.redirect(`/crm/lsa?${pq}&saved=sync`, 303);
      }
      if (action === 'preview' || action === 'import') {
        const input = String(b.input || '');
        if (Buffer.byteLength(input, 'utf8') > MAX_INPUT) return render(req, reply, { error: 'That is more than 900 KB. Split it into smaller pastes or files.' }, 413);
        const { leads, errors } = parseImportInput(input);
        const settings = await lsaSettings(scope.workspaceId, scope.projectId);
        const onlyIds = b.all_accounts === '1' ? [] : settings.customer_ids;
        if (action === 'preview') {
          const counts = await previewLsaLeads(scope, leads, { customerIds: onlyIds });
          const preview = { ...counts, errors: errors.slice(0, 20), errorCount: errors.length, allAccounts: b.all_accounts === '1' };
          if (wantsJson(req)) return { preview };
          return render(req, reply, { preview, input });
        }
        if (!leads.length) return render(req, reply, { error: errors[0] || 'No Google LSA leads found in that text.', input }, 400);
        const result = await importLsaLeads(scope, leads, { via: 'import', customerIds: onlyIds });
        if (wantsJson(req)) return { result, errors: errors.length };
        return render(req, reply, { result, flash: `Imported: ${result.created} new lead${result.created === 1 ? '' : 's'}, ${result.notes} follow-up message${result.notes === 1 ? '' : 's'} added as notes, ${result.duplicates} already in.` });
      }
      return reply.code(400).send({ error: 'Unknown action' });
    } catch (e) {
      if (!e.crm) throw e;
      if (wantsJson(req)) return reply.code(e.statusCode).send({ error: e.message });
      return render(req, reply, { error: e.message }, e.statusCode || 400);
    }
  });
}
