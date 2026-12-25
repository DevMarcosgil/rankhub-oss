// First-run and lifecycle operations for a single agency. Plan and brand always come from this tenant.
import { randomUUID } from 'node:crypto';
import { q, one } from '../db.js';
import { txRetry } from '../crm/store.js';
import { TRUE_PLAN_BUNDLE } from '../launch/phase0-core.js';
import { deps, ownSub, createSubAccount, getBrand, planAllowsAgency } from './core.js';
import { listPlans } from './saas.js';
import { setupChecklist } from './ops.js';
import { loadSnapshot } from './snapshots.js';
import { fail, positiveInt } from './util.js';
import { confirmAction, directAgency, editorialState, lockAgency, releaseDomains } from './trust.js';

export async function setIntake(auth, input) {
  const { agency, user } = await directAgency(auth, true);
  confirmAction(input);
  if (!['1','0'].includes(input.paused)) fail(400, 'Choose whether to pause or resume client intake.');
  const paused = input.paused === '1';
  return txRetry(async db => {
    await lockAgency(db, auth, { allowDowngrade: paused });
    const current = await db.get('SELECT paused FROM agency_intake WHERE workspace_id=? FOR UPDATE', [agency.id]);
    if (!!current?.paused === paused) return { ok: true, paused };
    await db.run(`INSERT INTO agency_intake (workspace_id,paused,updated_by) VALUES (?,?,?)
      ON DUPLICATE KEY UPDATE paused=VALUES(paused),updated_by=VALUES(updated_by)`, [agency.id, Number(paused), user.id]);
    await db.run('INSERT INTO crm_activity (workspace_id,project_id,actor_id,action,detail) VALUES (?,0,?,?,?)',
      [agency.id, user.id, paused ? 'agency.intake.pause' : 'agency.intake.resume', 'New accounts only']);
    return { ok: true, paused };
  });
}

export async function provisionClient(auth, input) {
  const { agency, user } = await directAgency(auth, true);
  confirmAction(input);
  if (!/^[a-zA-Z0-9_-]{12,96}$/.test(input.request_id) || typeof input.request_id !== 'string') fail(400, 'Use a unique request ID for each new client.');
  const name = input.childBrandName;
  if (typeof name !== 'string' || name.trim().length < 2 || name.length > 191) fail(400, 'Enter the client business name.');
  if (input.owner_email) fail(400, 'Use the client invitation form to send an owner invitation.');
  const plan_id = positiveInt(input.plan_id, 'Agency plan');
  const result = await createSubAccount(agency, user, { name, domain: input.domain, plan_id }, {
    requestId: input.request_id, loadSnapshot,
  });
  return {
    ok: true, replayed: !!result.replayed, invited: false, charged: false,
    child: { id: result.id, project_id: result.project_id, parent_workspace_id: agency.id, brand_name: result.name },
    snapshot: result.replayed ? 'check_history' : result.snapshot?.ok === false ? 'needs_review' : result.snapshot ? 'loaded' : 'none',
  };
}

export async function inviteFirstOwner(auth, clientId, input) {
  const { agency, user } = await directAgency(auth, true);
  const sub = await ownSub(agency.id, clientId);
  confirmAction(input);
  const email = typeof input.owner_email === 'string' ? input.owner_email.trim().toLowerCase() : '';
  const sent = await deps.createInvitation({ workspaceId: sub.id, invitedBy: user.id, email, role: 'owner' },
    { allowOwner: true, agencyId: agency.id });
  if (!sent.ok) fail(409, sent.error, 'invitation_failed');
  await q("INSERT INTO crm_activity (workspace_id,project_id,actor_id,action,entity_id,detail) VALUES (?,0,?,'agency.owner.invite',?,'First owner invitation')", [agency.id,user.id,sub.id]);
  return { ok: true };
}

export async function clientReadiness(workspaceId) {
  return q(`SELECT w.id,w.name,p.name AS plan_name,s.status AS plan_status,
    EXISTS (SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id
      WHERE m.workspace_id=w.id AND m.role='owner' AND u.deactivated_at IS NULL) AS has_owner,
    EXISTS (SELECT 1 FROM workspace_invitations i WHERE i.workspace_id=w.id AND i.role='owner'
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>NOW()) AS invited,
    EXISTS (SELECT 1 FROM agency_snapshot_loads l WHERE l.workspace_id=w.parent_workspace_id
      AND l.target_workspace_id=w.id) AS snapshot_loaded,
    EXISTS (SELECT 1 FROM agency_transfers t WHERE t.workspace_id=w.parent_workspace_id
      AND t.sub_workspace_id=w.id AND t.status='offered' AND t.expires_at>NOW()) AS transfer_pending
    FROM workspaces w LEFT JOIN saas_subscriptions s ON s.workspace_id=w.parent_workspace_id AND s.sub_workspace_id=w.id
    LEFT JOIN saas_plans p ON p.id=s.plan_id AND p.workspace_id=w.parent_workspace_id
    WHERE w.parent_workspace_id=? ORDER BY has_owner,w.name,w.id LIMIT 500`, [workspaceId]);
}

// Intentionally omit activity details, emails and platform ticket notes. A platform access change
// has a separate local activity row that belongs to the affected customer.
export async function accessTrail(auth, query = {}) {
  if (auth?.kind !== 'session' || auth.support || auth.internal || auth.impersonator ||
      !['owner','admin'].includes(auth.user?.role)) fail(403, 'Open this page using your own administrator account.');
  const before = query.before == null ? null : positiveInt(query.before, 'Previous event');
  const group = query.group || 'all';
  if (!['all','agency','security','trust'].includes(group)) fail(400, 'Choose a valid audit filter.');
  const pattern = { agency: 'agency.%', security: 'security.%', trust: 'agency.trust.%' }[group] || '%';
  const rows = await q(`SELECT id,created_at,action,actor_id,entity_id FROM crm_activity WHERE workspace_id=?
    AND project_id=0 AND (action LIKE 'agency.%' OR action LIKE 'security.%')
    AND action LIKE ? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 101`,
  [auth.workspace.id, pattern, before, before]);
  const events = rows.slice(0, 100).map(row => ({
    id: row.id, at: new Date(row.created_at).toISOString(), event: row.action,
    actor: row.action === 'security.platform.access' ? 'Platform operator' : row.actor_id ? 'User ' + row.actor_id : 'System',
    reference: row.action.startsWith('agency.') ? row.entity_id : null,
  }));
  return { events, group, before, next: rows.length > 100 ? events.at(-1).id : null };
}

export async function launchModel(auth, query) {
  const { agency, user } = await directAgency(auth);
  const id = agency.id;
  const [brand, check, domains, plans, clients, documents, intake, audit] = await Promise.all([
    getBrand(id), setupChecklist(id), releaseDomains(auth), listPlans(id, { includeInactive: false }),
    clientReadiness(id), editorialState(id), one('SELECT paused FROM agency_intake WHERE workspace_id=?', [id]), accessTrail(auth, query),
  ]);
  // The guided form requires a name and an app host. A logo or email-only domain cannot satisfy those steps.
  const steps = check.steps.map(step => {
    if (step.key === 'brand') return { ...step, label: 'Save a brand name', done: !!brand.brand_name };
    if (step.key === 'domain') return { ...step, label: 'Verify a domain for the app', done: domains.length > 0 };
    return step;
  });
  return {
    brand, steps, domains, documents, clients, plans, audit, paused: !!intake?.paused,
    requestId: randomUUID(), owner: user.role === 'owner', eligible: planAllowsAgency(agency.plan),
    limit: agency.plan === 'agency' ? TRUE_PLAN_BUNDLE.agency.max_child_workspaces : null,
  };
}
