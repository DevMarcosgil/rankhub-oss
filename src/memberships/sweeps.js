// Batch C daily sweep (the payments sweep's shape): two flag-gated passes, each a no-op while its flag is off.
//  - D-A4-109: a credential expiring within 7 days gets one reminder through the guarded queue, then is marked
//    reminded so it is not sent again. While sending is off the reminder lands as a blocked draft.
//  - GHL-224: day-based unlock rules are granted for every active member of every group that has one.
import { q } from '../db.js';
import { tx } from '../crm/store.js';
import { enqueue, registerJob } from '../jobs.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';
import { applyUnlocks } from './groups-core.js';
import './access.js'; // registers the grantOffer hook applyUnlocks runs through
import { config } from '../config.js';

export const MEM_SWEEP_JOB = 'mem_daily_sweep';

export async function credentialReminders() {
  if (!config.crm.membershipCertExpiry) return 0;
  const rows = await q(`SELECT cr.id, cr.title, cr.expires_at, cr.workspace_id, cr.project_id, m.contact_id FROM mem_credentials cr
    JOIN mem_members m ON m.id=cr.member_id AND m.workspace_id=cr.workspace_id AND m.project_id=cr.project_id
    WHERE cr.expires_at IS NOT NULL AND cr.expires_at > NOW() AND cr.expires_at <= DATE_ADD(NOW(), INTERVAL 7 DAY)
      AND cr.expiry_reminded_at IS NULL AND cr.revoked_at IS NULL AND m.contact_id IS NOT NULL LIMIT 200`);
  let n = 0;
  for (const r of rows) {
    const scope = { workspaceId: r.workspace_id, projectId: r.project_id, userId: null };
    await tx(async (db) => {
      const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [r.contact_id, scope.workspaceId, scope.projectId]);
      if (!contact) return;
      const when = new Date(r.expires_at).toISOString().slice(0, 10);
      await queueMoneyMessage(db, scope, contact, { channel: 'email', subject: `Your ${r.title} expires on ${when}`, body: `Your credential "${r.title}" expires on ${when}. Open your portal to see what to do next, or ask the team about renewing it.` });
      await db.run('UPDATE mem_credentials SET expiry_reminded_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [r.id, scope.workspaceId, scope.projectId]);
      n++;
    });
  }
  return n;
}

export async function daysUnlockGrants() {
  if (!config.crm.membershipUnlockKinds) return 0;
  const projects = await q("SELECT DISTINCT workspace_id, project_id FROM mem_unlock_rules WHERE kind='days'");
  let n = 0;
  for (const p of projects) {
    const scope = { workspaceId: p.workspace_id, projectId: p.project_id, userId: null };
    const groups = await q("SELECT DISTINCT group_id FROM mem_unlock_rules WHERE kind='days' AND workspace_id=? AND project_id=?", [p.workspace_id, p.project_id]);
    for (const g of groups) {
      const members = await q("SELECT member_id, level FROM mem_group_members WHERE group_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.group_id, p.workspace_id, p.project_id]);
      for (const m of members) n += await tx((db) => applyUnlocks(db, scope, g.group_id, m.member_id, Number(m.level) || 1));
    }
  }
  return n;
}

export async function runMemSweeps({ log = () => {} } = {}) {
  const out = {};
  for (const [k, fn] of [['credential_reminders', credentialReminders], ['days_unlocks', daysUnlockGrants]]) {
    try { out[k] = await fn(); } catch (e) { out[k] = `error: ${e.message}`; log('error', `membership sweep ${k}: ${e.message}`); }
  }
  return out;
}
export async function ensureMemSweepJob() {
  try { return await enqueue(MEM_SWEEP_JOB, { key: MEM_SWEEP_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(MEM_SWEEP_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runMemSweeps({ log });
  return { done: false, next: new Date(Date.now() + 86400000), payload: { ...job.payload, last: result } };
});
