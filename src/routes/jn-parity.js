// src/routes/jn-parity.js — JobNimbus parity closeout (PR #772) staff page endpoints.
// Form posts from the Field pages: JN-072 override total, JN-140 image quality,
// JN-170 scout voice parse/confirm, Fall 2026 loan tracker save. Every handler is
// session-scoped (workspace + owned project), permission-checked, and redirects back
// to the page the form lives on. Nothing here sends anything anywhere.
import { q, one } from '../db.js';
import { txRetry, fail, activity } from '../crm/store.js';
import { centsOf, ownedDoc, excludedLine, recompute } from '../crm/payments.js';
import { isAssignedOnly, requireContactOwn, requireJobAccess } from '../field/job-access.js';
import { ownedProject } from '../connections.js';
import { can } from '../field/team.js';
import { rebalanceLinesToTargetTotal } from '../field/jn-override-total.js';
import { saveImageQualityPrefs } from '../field/jn-image-quality.js';
import { parseFieldVoiceCommand, routeAnalyticsQuestion } from '../field/jn-scout-voice.js';
import { saveJobLoan } from '../field/jn-loan-tracker.js';
import * as proposalStore from '../field/proposals.js';

const scopeOf = async (req) => {
  const workspaceId = req.auth.workspace.id;
  const project = await ownedProject(workspaceId, Number(req.query?.project || req.body?.project || req.cookies?.rh_project) || null);
  return { workspaceId, projectId: project.id, userId: req.auth.user?.id ?? null, project };
};
const back = (req, fallback) => {
  const ref = String(req.headers.referer || '');
  try {
    const u = new URL(ref);
    if (u.origin === new URL(req.protocol + '://' + req.hostname).origin || ref.startsWith('/')) return ref;
  } catch { /* fall through */ }
  return fallback;
};
const errBack = (req, reply, fallback, e) => {
  const msg = encodeURIComponent(String(e?.message || 'Something went wrong').slice(0, 200));
  const sep = fallback.includes('?') ? '&' : '?';
  return reply.code(303).redirect(`${fallback}${sep}jn_error=${msg}`);
};

// JN-170 preview stash: one pending preview per (workspace, project, user) in the KV table.
const stashKey = (s) => `scout.preview.${s.projectId}.${s.userId || 0}`;
async function stashPreview(s, preview) {
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)',
    [s.workspaceId, stashKey(s), JSON.stringify(preview)]);
}
export async function readScoutPreview(s) {
  const row = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [s.workspaceId, stashKey(s)]).catch(() => null);
  if (!row?.v) return null;
  try { return JSON.parse(row.v); } catch { return null; }
}
async function clearScoutPreview(s) {
  await q('DELETE FROM field_workspace_kv WHERE workspace_id=? AND k=?', [s.workspaceId, stashKey(s)]).catch(() => {});
}

async function recordOverride(db, scope, kind, id, previous, target, count, optionKey = '') {
  // The Field audit enum stores estimate/proposal only. Invoice changes belong
  // in the CRM activity trail and must never be labelled as estimates.
  if (kind !== 'invoice') {
    await db.run(`INSERT INTO field_estimate_price_overrides
      (workspace_id, project_id, document_kind, document_id, previous_total_cents, target_total_cents, rebalanced_lines_count, applied_by)
      VALUES (?,?,?,?,?,?,?,?)`, [scope.workspaceId,scope.projectId,kind,id,previous,target,count,scope.userId]);
  }
  await activity(db, scope, kind + '.price_override', id,
    (optionKey ? 'Option ' + optionKey + ' · ' : '') + previous + ' to ' + target + ' cents · ' + count + ' lines rebalanced');
}

async function lockPricedDocument(db, scope, kind, id) {
  const doc = await ownedDoc(db, scope, id, true);
  if (doc.kind !== kind) fail(404, 'Document not found');
  if (doc.field_job_id) await requireJobAccess(scope, doc.field_job_id, 'Document not found', db);
  else if (await isAssignedOnly(scope, db)) fail(404, 'Document not found');
  await requireContactOwn(scope, doc.contact_id, db, 'Document not found');
  if (doc.status !== 'draft' || Number(doc.paid_cents) || Number(doc.credited_cents) || doc.snapshot) fail(409, 'Only unpaid drafts can be rebalanced.');
  return doc;
}

async function adjustDocument(scope, kind, id, revision, target) {
  return txRetry(async db => {
    const doc = await lockPricedDocument(db, scope, kind, id);
    if (Number(doc.revision) !== revision) fail(409, 'This document changed. Refresh before saving.');
    if (doc.currency !== 'USD' || doc.adjusted_subtotal_cents != null || doc.coupon_id || Number(doc.discount_cents) ||
        Number(doc.discount_rate_bp) || Number(doc.tax_cents) || Number(doc.roofr_fee_cents)) {
      fail(409, 'Use the document editor to change a price with taxes, fees, discounts or an adjusted subtotal.');
    }
    const rows = await db.all(`SELECT * FROM crm_document_lines
      WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY position,id FOR UPDATE`, [id,scope.workspaceId,scope.projectId]);
    const lines = rows.filter(l => !excludedLine(l)).map(l => ({
      id: l.id, quantity: Number(l.quantity_milli) / 1000, unit_price_cents: Number(l.unit_price_cents),
      total_cents: Number(l.line_total_cents),
      locked: l.sub_total_cents != null || !!l.field_source_type || !!Number(l.is_fee) || !!Number(l.is_tip),
    }));
    const result = rebalanceLinesToTargetTotal(lines, target);
    if (result.previous_total_cents !== Number(doc.total_cents)) fail(409, 'Review the document totals before overriding.');
    for (const line of result.lines) {
      if (line.locked || line.previous_total_cents == null) continue;
      if (line.unit_price_cents < 0 || line.unit_price_cents > 100000000000) fail(400, 'Choose a smaller target.');
      await db.run(`UPDATE crm_document_lines SET unit_price_cents=?
        WHERE id=? AND document_id=? AND workspace_id=? AND project_id=?`,
        [line.unit_price_cents, line.id, id, scope.workspaceId, scope.projectId]);
    }
    // Use exactly the same subtotal, tax, fee and revision logic as the editor.
    // A non-integral unit price can make the requested target impossible.
    const calculated = await recompute(db, doc);
    if (calculated.total !== BigInt(target) || calculated.subtotal !== BigInt(target)) {
      fail(409, 'This amount cannot be represented exactly. Review unit prices and taxes in the editor.');
    }
    await recordOverride(db,scope,kind,id,result.previous_total_cents,target,result.rebalanced_count);
  });
}

async function adjustProposal(scope, id, revision, target, key) {
  if (typeof key !== 'string' || !/^[a-z0-9]{1,64}$/.test(key)) fail(400, 'Choose a priced proposal option.');
  const edit = { id, revision, [`oe__${key}__subtotal_override`]: (target / 100).toFixed(2) };
  return proposalStore.updateProposal(scope, edit, async (db, draft, calculated) => {
    // Lock the linked CRM document after the proposal, matching the send path.
    await lockPricedDocument(db, scope, 'proposal', draft.document_id);
    const previous = proposalStore.parse(draft.options, []).find(o => o.key === key);
    const next = calculated.find(o => o.key === key);
    if (!previous?.ready || !next?.ready) fail(409, 'This option needs a complete price first.');
    if (previous.tax_cents || previous.discount_cents || next.tax_cents || next.discount_cents ||
        next.total_cents !== target || next.subtotal_override_cents !== target) {
      fail(409, 'The target cannot be applied exactly. Review this option in the proposal editor.');
    }
    // A proposal adjustment changes the option subtotal. Catalog lines stay intact.
    await recordOverride(db,scope,'proposal',id,previous.total_cents,target,0,key);
  });
}

export default async function jnParityRoutes(app) {
  // ---- JN-072: override total price -------------------------------------------
  app.post('/field/proposal/override-total', async (req, reply) => {
    const project = req.query?.project ?? req.body?.project;
    if (!['string','number'].includes(typeof project) || !/^[1-9]\d{0,9}$/.test(String(project))) {
      return reply.code(400).send({ error: 'project_required' });
    }
    const s = await scopeOf(req).catch(() => null);
    if (!s) return reply.code(404).send({ error: 'project_not_found' });
    const isCrm = ['estimate','invoice'].includes(req.body?.document_kind);
    const docId = Number(req.body?.document_id || 0);
    const fallback = isCrm ? `/crm/payments?project=${s.projectId}&tab=${req.body.document_kind}s&doc=${docId}` :
      `/field/proposal?project=${s.projectId}&id=${docId}`;
    try {
      if (!(await can(s, 'money.view')) || !(await can(s, 'money.edit'))) fail(403, 'Overriding a total needs the "money.edit" permission.');
      const { document_kind: kind, document_id: rawId, revision: rawRevision, target_total_dollars: amount, option_key: option } = req.body || {};
      if (!req.apps.has('field') || (kind !== 'proposal' && !req.apps.has('crm'))) fail(403, 'Check your workspace apps.');
      const id = Number(rawId);
      const revision = Number(rawRevision);
      if (!Number.isSafeInteger(id) || id < 1 || !['proposal','estimate','invoice'].includes(kind)) fail(400, 'Choose a draft document.');
      if (!Number.isSafeInteger(revision) || revision < 1) fail(409, 'Refresh this draft before saving.');
      if (!['string','number'].includes(typeof amount) || !/^\d{1,10}(?:\.\d{1,2})?$/.test(String(amount))) fail(400, 'Enter the target in dollars and cents.');
      const target = Number(centsOf(amount, 'Target total'));
      if (kind === 'proposal') await adjustProposal(s,id,revision,target,option);
      else await adjustDocument(s,kind,id,revision,target);
      return reply.code(303).redirect(fallback);
    } catch (e) {
      if (e?.statusCode) return errBack(req, reply, fallback, e);
      throw e;
    }
  });

  // ---- JN-140: photo upload quality -------------------------------------------
  app.post('/field/settings/image-quality', async (req, reply) => {
    const s = await scopeOf(req).catch(() => null);
    if (!s) return reply.code(404).send({ error: 'project_not_found' });
    const fallback = `/field/settings?project=${s.projectId}&tab=branding`;
    try {
      if (!(await can(s, 'documents.edit'))) fail(403, 'Changing photo upload quality needs the "documents.edit" permission.');
      await saveImageQualityPrefs(s, {
        preset: String(req.body?.preset || 'high'),
        strip_gps_on_share: String(req.body?.strip_gps_on_share || '') === '1',
      });
      return reply.code(303).redirect(back(req, fallback));
    } catch (e) {
      if (e?.statusCode) return errBack(req, reply, fallback, e);
      throw e;
    }
  });

  // ---- JN-170: scout voice parse + confirm -------------------------------------
  app.post('/field/scout/parse', async (req, reply) => {
    const s = await scopeOf(req).catch(() => null);
    if (!s) return reply.code(404).send({ error: 'project_not_found' });
    const fallback = `/field/home?project=${s.projectId}`;
    try {
      const transcript = String(req.body?.transcript || '').slice(0, 300);
      const parsed = parseFieldVoiceCommand(transcript);
      if (parsed.recognized) {
        await stashPreview(s, parsed);
        return reply.code(303).redirect(fallback);
      }
      const routed = routeAnalyticsQuestion(transcript);
      if (routed.matched && routed.dashboard) {
        const sep = routed.dashboard.route.includes('?') ? '&' : '?';
        return reply.code(303).redirect(`${routed.dashboard.route}${sep}project=${s.projectId}`);
      }
      await stashPreview(s, parsed);
      return reply.code(303).redirect(fallback);
    } catch (e) {
      if (e?.statusCode) return errBack(req, reply, fallback, e);
      throw e;
    }
  });

  app.post('/field/scout/confirm', async (req, reply) => {
    const s = await scopeOf(req).catch(() => null);
    if (!s) return reply.code(404).send({ error: 'project_not_found' });
    const fallback = `/field/home?project=${s.projectId}`;
    try {
      if (!(await can(s, 'jobs.edit'))) fail(403, 'Applying a field command needs the "jobs.edit" permission.');
      let payload = null;
      try { payload = JSON.parse(String(req.body?.payload || '')); } catch { /* validated below */ }
      const action = String(req.body?.action || payload?.action || '');
      const jobId = Number(req.body?.job_id || payload?.job_id || 0);
      if (!payload || payload.action !== action || Number(payload.job_id) !== jobId) fail(400, 'Preview payload does not match. Parse the command again.');
      const job = await one('SELECT id, contact_id, status FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, s.workspaceId, s.projectId]);
      if (!job) fail(404, 'Job not found');

      if (action === 'move_job_status') {
        const target = String(payload.target_status || '').trim();
        const okStatus = await one('SELECT label FROM field_statuses WHERE workspace_id=? AND project_id=? AND label=? AND archived_at IS NULL LIMIT 1', [s.workspaceId, s.projectId, target]);
        if (!okStatus) fail(400, `"${target}" is not a status on this board.`);
        await q('UPDATE field_jobs SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [target, jobId, s.workspaceId, s.projectId]);
      } else if (action === 'add_job_note') {
        const body = String(payload.body || '').slice(0, 500);
        if (!body) fail(400, 'Note text is empty.');
        await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
          [s.workspaceId, s.projectId, s.userId, 'job_note', jobId, body]);
      } else if (action === 'create_job_task') {
        if (job.contact_id == null) fail(400, 'This job has no customer contact, so a task cannot be attached yet.');
        const title = String(payload.title || '').slice(0, 160);
        if (!title) fail(400, 'Task title is empty.');
        await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, job_id) VALUES (?,?,?,?,?)',
          [s.workspaceId, s.projectId, job.contact_id, title, jobId]);
      } else {
        fail(400, 'Unknown scout action');
      }
      await clearScoutPreview(s);
      return reply.code(303).redirect(fallback);
    } catch (e) {
      if (e?.statusCode) return errBack(req, reply, fallback, e);
      throw e;
    }
  });

  // ---- Fall 2026: loan tracker save ---------------------------------------------
  app.post('/field/job/loan', async (req, reply) => {
    const s = await scopeOf(req).catch(() => null);
    if (!s) return reply.code(404).send({ error: 'project_not_found' });
    const jobId = Number(req.query?.job || req.body?.field_job_id || 0);
    const fallback = `/field/job?project=${s.projectId}&job=${jobId}`;
    try {
      if (!(await can(s, 'money.edit'))) fail(403, 'Saving a loan record needs the "money.edit" permission.');
      await saveJobLoan(s, { ...req.body, field_job_id: jobId });
      return reply.code(303).redirect(back(req, fallback));
    } catch (e) {
      if (e?.statusCode) return errBack(req, reply, fallback, e);
      throw e;
    }
  });
}
