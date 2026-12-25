// Bulk SMS (GHL parity wave 2, lane 18; GHL-078): one text to a smart list or a hand-picked set of contacts, now or later,
// released in batches (a few every N minutes). It reuses the normal conversation draft and send gate for every recipient, so
// consent, a missing mobile number and the sending switch apply to each one exactly as for a single text: while SMS sending
// is off (no provider is installed) every item ends 'blocked' with the reason and the draft is kept. Nothing is sent from here.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import { queryContacts, readSmartList } from './depth.js';
import { openConversation, saveDraft, requestSend } from './messaging.js';
import { registerJob, enqueue } from '../jobs.js';
import { normalizeRun, dueTimes, MAX_RUN_RECIPIENTS } from './ads-rules.js';

export const TICK_JOB = 'crm_bulk_sms_tick';
const PER_TICK = 100;

export async function listRuns(scope) {
  return q(`SELECT r.*, (SELECT COUNT(*) FROM crm_bulk_sms_items i WHERE i.run_id=r.id AND i.workspace_id=r.workspace_id AND i.status='pending') AS pending,
    (SELECT COUNT(*) FROM crm_bulk_sms_items i WHERE i.run_id=r.id AND i.workspace_id=r.workspace_id AND i.status='blocked') AS blocked,
    (SELECT COUNT(*) FROM crm_bulk_sms_items i WHERE i.run_id=r.id AND i.workspace_id=r.workspace_id AND i.status='sent') AS sent
    FROM crm_bulk_sms_runs r WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
}
export async function runItems(scope, runId, { carrier = false } = {}) {
  const r = await one('SELECT id FROM crm_bulk_sms_runs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(runId, 'Batch'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Batch not found');
  if (!carrier) return q('SELECT i.status, i.reason, i.due_at, c.name FROM crm_bulk_sms_items i JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id WHERE i.run_id=? AND i.workspace_id=? ORDER BY i.due_at, i.id LIMIT 500', [r.id, scope.workspaceId]);
  // GHL-333: the text's carrier result, read from its message row ('' = no report yet; never a guessed result).
  const rows = await q(`SELECT i.status, i.reason, i.due_at, c.name, m.provider_response, m.status AS message_status, m.delivery_error FROM crm_bulk_sms_items i
    JOIN crm_contacts c ON c.id=i.contact_id AND c.workspace_id=i.workspace_id
    LEFT JOIN crm_messages m ON m.id=i.message_id AND m.workspace_id=i.workspace_id AND m.project_id=?
    WHERE i.run_id=? AND i.workspace_id=? ORDER BY i.due_at, i.id LIMIT 500`, [scope.projectId, r.id, scope.workspaceId]);
  return rows.map(({ provider_response, message_status, delivery_error, ...x }) => ({
    ...x,
    carrier: message_status === 'failed' ? 'failed' : provider_response === 'delivered' ? 'delivered' : '',
    delivery_error: message_status === 'failed' ? String(delivery_error || '') : '',
  }));
}
// GHL-333: delivered and failed texts per batch, counted from the carrier status of the messages the batch made.
// Map: run id -> { delivered, failed }. A batch with no messages yet is absent from the map.
export async function runDelivery(scope, runIds) {
  const ids = [...new Set(runIds.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))];
  if (!ids.length) return new Map();
  const rows = await q(`SELECT i.run_id, SUM(m.provider_response='delivered') AS delivered, SUM(m.status='failed') AS failed
    FROM crm_bulk_sms_items i
    JOIN crm_bulk_sms_runs r ON r.id=i.run_id AND r.workspace_id=i.workspace_id AND r.project_id=?
    JOIN crm_messages m ON m.id=i.message_id AND m.workspace_id=i.workspace_id AND m.project_id=?
    WHERE i.workspace_id=? AND i.run_id IN (${ids.map(() => '?').join(',')}) GROUP BY i.run_id`, [scope.projectId, scope.projectId, scope.workspaceId, ...ids]);
  return new Map(rows.map((r) => [Number(r.run_id), { delivered: Number(r.delivered || 0), failed: Number(r.failed || 0) }]));
}
// input: name, body, batch_size, interval_minutes, start_at (ISO with an offset; blank = now) and either list_id or contact_ids.
export async function createRun(scope, input) {
  const v = normalizeRun(input);
  let start = Date.now();
  if (input.start_at) {
    if (!/(Z|[+-]\d\d:\d\d)$/.test(String(input.start_at))) fail(400, 'Choose a start time with its time zone');
    start = Date.parse(String(input.start_at));
    if (!Number.isFinite(start)) fail(400, 'Choose a valid start time');
    if (start > Date.now() + 90 * 86400000) fail(400, 'Start within 90 days');
  }
  let ids = [];
  if (input.list_id) ids = (await queryContacts(scope, (await readSmartList(scope, input.list_id)).filters, { limit: 1000 })).items.map((c) => Number(c.id));
  else {
    const raw = Array.isArray(input.contact_ids) ? input.contact_ids : String(input.contact_ids ?? '').split(',');
    ids = [...new Set(raw.map((x) => String(x).trim()).filter(Boolean).map((x) => idOf(x, 'Contact')))];
  }
  if (!ids.length) fail(400, 'Choose a smart list or at least one contact');
  if (ids.length > MAX_RUN_RECIPIENTS) fail(400, `A batch can go to up to ${MAX_RUN_RECIPIENTS} contacts`);
  return tx(async (db) => {
    const found = ids.length ? await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL AND merged_into_id IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...ids]) : [];
    if (found.length !== ids.length) fail(404, 'A contact was not found in this project');
    const r = await db.run("INSERT INTO crm_bulk_sms_runs (workspace_id, project_id, name, body, batch_size, interval_minutes, start_at, status, total, created_by) VALUES (?,?,?,?,?,?,?,'scheduled',?,?)",
      [scope.workspaceId, scope.projectId, v.name, v.body, v.batch_size, v.interval_minutes, new Date(start), found.length, scope.userId ?? null]);
    const due = dueTimes(found.length, start, v.batch_size, v.interval_minutes);
    for (const [i, c] of found.entries()) await db.run('INSERT INTO crm_bulk_sms_items (workspace_id, project_id, run_id, contact_id, due_at) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, c.id, new Date(due[i])]);
    await activity(db, scope, 'bulk_sms.created', r.insertId, `${v.name}: ${found.length} contacts, ${v.batch_size} every ${v.interval_minutes} min`);
    db.after(() => enqueue(TICK_JOB, { key: `bulk-sms:${scope.workspaceId}:${Math.floor(Date.now() / 60000)}` }, { workspaceId: scope.workspaceId, dedupe: true }));
    return { id: r.insertId, total: found.length };
  });
}
export async function cancelRun(scope, input) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_bulk_sms_runs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.run_id, 'Batch'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Batch not found');
    const x = await db.run("UPDATE crm_bulk_sms_items SET status='skipped', reason='Batch cancelled', processed_at=CURRENT_TIMESTAMP WHERE run_id=? AND workspace_id=? AND status='pending'", [r.id, scope.workspaceId]);
    await db.run("UPDATE crm_bulk_sms_runs SET status='cancelled' WHERE id=? AND workspace_id=?", [r.id, scope.workspaceId]);
    await activity(db, scope, 'bulk_sms.cancelled', r.id, `${r.name}: ${x.affectedRows} not sent`);
    return { id: Number(r.id), cancelled: Number(x.affectedRows) };
  });
}
// One workspace's due items, a bounded number per pass. Each becomes a draft through the normal path and then goes to the send gate.
export async function processDue(workspaceId, { now = Date.now() } = {}) {
  const items = await q("SELECT i.*, r.body, r.created_by FROM crm_bulk_sms_items i JOIN crm_bulk_sms_runs r ON r.id=i.run_id AND r.workspace_id=i.workspace_id WHERE i.workspace_id=? AND i.status='pending' AND i.due_at<=? AND r.status IN ('scheduled','running') ORDER BY i.due_at, i.id LIMIT ?", [workspaceId, new Date(now), PER_TICK]);
  const out = { drafted: 0, blocked: 0, sent: 0, failed: 0 };
  const touched = new Set();
  for (const it of items) {
    const scope = { workspaceId: Number(it.workspace_id), projectId: Number(it.project_id), userId: it.created_by == null ? null : Number(it.created_by) };
    touched.add(Number(it.run_id));
    const claimed = await q("UPDATE crm_bulk_sms_items SET status='working' WHERE id=? AND workspace_id=? AND status='pending'", [it.id, workspaceId]);
    if (!Number(claimed.affectedRows)) continue;
    try {
      const conv = await openConversation(scope, { contact_id: it.contact_id, channel: 'sms' });
      const draft = await saveDraft(scope, { conversation_id: conv.id, body: it.body });
      const res = await requestSend(scope, { message_id: draft.id, automated: true });
      const status = res.sent ? 'sent' : 'blocked';
      await q('UPDATE crm_bulk_sms_items SET status=?, reason=?, message_id=?, processed_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?', [status, String(res.reason || '').slice(0, 200), draft.id, it.id, workspaceId]);
      out.drafted++; out[status]++;
    } catch (e) {
      if (!e.crm) { await q("UPDATE crm_bulk_sms_items SET status='pending' WHERE id=? AND workspace_id=?", [it.id, workspaceId]); throw e; }
      await q("UPDATE crm_bulk_sms_items SET status='skipped', reason=?, processed_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?", [String(e.message).slice(0, 200), it.id, workspaceId]);
      out.failed++;
    }
  }
  for (const runId of touched) {
    const left = await one("SELECT COUNT(*) AS n FROM crm_bulk_sms_items WHERE run_id=? AND workspace_id=? AND status IN ('pending','working')", [runId, workspaceId]);
    await q("UPDATE crm_bulk_sms_runs SET status=? WHERE id=? AND workspace_id=? AND status IN ('scheduled','running')", [Number(left.n) ? 'running' : 'done', runId, workspaceId]);
  }
  return out;
}
export async function ensureBulkSmsJobs({ now = Date.now() } = {}) {
  const rows = await q("SELECT DISTINCT workspace_id FROM crm_bulk_sms_items WHERE workspace_id > 0 AND status='pending' AND due_at<=? LIMIT 200", [new Date(now)]).catch(() => []);
  for (const r of rows) await enqueue(TICK_JOB, { key: `bulk-sms:${r.workspace_id}:${Math.floor(now / 60000)}` }, { workspaceId: r.workspace_id, dedupe: true });
  return rows.length;
}
registerJob(TICK_JOB, async (job) => ({ done: true, result: await processDue(job.workspace_id) }));
