// One reminder, requested by one verified owner after cancellation. No CRM contacts or agency senders.
import { createHash } from 'node:crypto';
import { one } from './db.js';
import { txRetry } from './crm/store.js';

export const enabled = () => process.env.BILLING_EMAIL_ENABLED === '1' && process.env.BILLING_LIFECYCLE_ENABLED === '1';
export const addressKey = address => createHash('sha256').update(address.trim().toLowerCase()).digest('hex');

export async function latestSubscription(db, workspaceId, lock = false) {
  return db.get(`SELECT s.provider,s.status,s.subscription_id,s.last_event_id FROM billing_accounts a
    JOIN billing_subscriptions s ON s.workspace_id=a.workspace_id AND s.provider=a.provider
      AND s.customer_id=a.customer_id AND s.subscription_id=a.active_subscription_id
    WHERE a.workspace_id=? ORDER BY s.status='canceled',s.last_event_at DESC,s.subscription_id LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [workspaceId]);
}

export async function verifiedOwner(db, workspaceId, userId = null, lock = false) {
  return db.get(`SELECT u.email,u.id,w.name,w.plan FROM workspace_members m
    JOIN users u ON u.id=m.user_id JOIN workspaces w ON w.id=m.workspace_id
    WHERE m.workspace_id=? AND m.role='owner' AND u.email_verified_at IS NOT NULL AND u.deactivated_at IS NULL
      AND w.delete_requested_at IS NULL AND w.plan<>'internal' AND (? IS NULL OR u.id=?)
      ORDER BY u.id LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [workspaceId, userId, userId]);
}

const pending = (db, w, u, lock = false) => db.get(`SELECT id,run_after FROM jobs
  WHERE workspace_id=? AND type='billing_notice' AND state IN ('queued','running') AND result IS NULL
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.kind'))='restart'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.ownerId'))=? ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [w, String(u)]);

export async function reminderView(auth, subscription) {
  if (!enabled()) return null;
  const db = { get: one };
  const w = auth.workspace.id, u = auth.user.id;
  const owner = await verifiedOwner(db, w, u);
  if (!owner) return null;
  const reminder = await pending(db, w, u);
  if (!reminder && (owner.plan !== 'free' || subscription?.status !== 'canceled')) return null;
  return { scheduled: !!reminder, date: reminder?.run_after?.toISOString().slice(0, 10) };
}

export async function changeReminder(auth, action) {
  if (!enabled()) return 404;
  if (!['schedule', 'cancel'].includes(action)) return 400;
  const w = auth.workspace.id, u = auth.user.id;
  return txRetry(async db => {
    const owner = await verifiedOwner(db, w, u, true);
    if (!owner) return 403;
    const old = await pending(db, w, u, true);
    if (action === 'cancel') {
      if (!old) return 409;
      const result = await db.run(`UPDATE jobs SET state='done',result=JSON_OBJECT('delivery','canceled'),
        lease_token=NULL,lease_expires_at=NULL,active_dedupe_key=NULL WHERE workspace_id=? AND id=? AND type='billing_notice'
        AND result IS NULL AND state IN ('queued','running')`, [w,old.id]);
      if (result.affectedRows !== 1 || await pending(db, w, u)) throw new Error('Unable to verify reminder cancellation');
      return 303;
    }
    const sub = await latestSubscription(db, w, true);
    if (owner.plan !== 'free' || sub?.status !== 'canceled' || !sub.last_event_id) return 409;
    if (old) return 303;
    const payload = { kind: 'restart', ownerId: u, addressKey: addressKey(owner.email),
      subscriptionId: sub.subscription_id, provider: sub.provider, eventId: sub.last_event_id };
    const created = await db.run("INSERT INTO jobs(workspace_id,type,payload,run_after) VALUES (?,'billing_notice',?,DATE_ADD(NOW(), INTERVAL 7 DAY))", [w, JSON.stringify(payload)]);
    if ((await pending(db,w,u))?.id !== created.insertId) throw new Error('Unable to verify reminder');
    return 303;
  });
}
