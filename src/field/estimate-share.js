// Share one estimate with another company (another workspace the person belongs to).
// read: they can open it. revise: they can copy it into one of their jobs as a new draft.
// Totals are included on that read only when the grant's show_totals flag is on. It defaults off.
// The copy keeps the typed lines. It does not point at the other company's catalog or trade.
import { q, one } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { writeLog } from './store.js';
import { jsonOf } from './measure.js';

const ACCESS = ['read', 'revise'];
const on = (v) => v === true || v === 1 || v === '1' || v === 'true';

export async function otherCompanies(scope) {
  const rows = await q(`SELECT w.id AS workspace_id, w.name AS workspace_name, p.id AS project_id, p.name AS project_name
    FROM workspace_members m
    JOIN workspaces w ON w.id = m.workspace_id
    JOIN projects p ON p.workspace_id = w.id
    WHERE m.user_id = ? AND NOT (w.id = ? AND p.id = ?)
    ORDER BY w.name, p.name LIMIT 100`, [scope.userId, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ workspace_id: Number(r.workspace_id), workspace_name: r.workspace_name, project_id: Number(r.project_id), project_name: r.project_name }));
}

export async function listShares(scope, estimateId) {
  const rows = await q(`SELECT s.id, s.grantee_workspace_id, s.grantee_project_id, s.access, s.show_totals, w.name AS workspace_name, p.name AS project_name
    FROM field_estimate_shares s
    JOIN workspaces w ON w.id = s.grantee_workspace_id
    JOIN projects p ON p.id = s.grantee_project_id AND p.workspace_id = w.id
    WHERE s.estimate_id = ? AND s.workspace_id = ? AND s.project_id = ?
    ORDER BY s.id`, [estimateId, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), workspace_id: Number(r.grantee_workspace_id), project_id: Number(r.grantee_project_id), workspace_name: r.workspace_name, project_name: r.project_name, access: r.access, show_totals: Number(r.show_totals) === 1 }));
}

async function ownEstimate(scope, estimateId) {
  const est = await one('SELECT id, job_id FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [estimateId, scope.workspaceId, scope.projectId]);
  if (!est) fail(404, 'Estimate not found');
  await requireJobAccess(scope, est.job_id, 'Estimate not found');
  return est;
}

export async function grantShare(scope, input = {}) {
  const estimateId = idOf(input.id ?? input.estimate_id, 'Estimate');
  const access = ACCESS.includes(input.access) ? input.access : fail(400, 'Access is read or revise.');
  if (input.grantee && !input.grantee_workspace_id) {
    const [w, p] = String(input.grantee).split(':');
    input.grantee_workspace_id = w;
    input.grantee_project_id = p;
  }
  const gw = Number(input.grantee_workspace_id);
  const gp = Number(input.grantee_project_id);
  if (!gw || !gp) fail(400, 'Choose another company.');
  const est = await ownEstimate(scope, estimateId);
  const member = await one('SELECT m.user_id FROM workspace_members m JOIN projects p ON p.workspace_id = m.workspace_id AND p.id = ? WHERE m.user_id = ? AND m.workspace_id = ?', [gp, scope.userId, gw]);
  if (!member) fail(404, 'That company is not one you belong to.');
  if (gw === Number(scope.workspaceId) && gp === Number(scope.projectId)) fail(400, 'Choose a different company.');
  const show = on(input.show_totals) ? 1 : 0;
  await q(`INSERT INTO field_estimate_shares (workspace_id, project_id, estimate_id, grantee_workspace_id, grantee_project_id, access, show_totals, created_by)
    VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE access=VALUES(access), show_totals=VALUES(show_totals)`, [scope.workspaceId, scope.projectId, est.id, gw, gp, access, show, scope.userId ?? null]);
  return { estimate_id: Number(est.id), grantee_workspace_id: gw, grantee_project_id: gp, access, show_totals: show === 1 };
}

export async function revokeShare(scope, input = {}) {
  const estimateId = idOf(input.id ?? input.estimate_id, 'Estimate');
  const shareId = idOf(input.share_id, 'Share');
  const est = await ownEstimate(scope, estimateId);
  const row = await one('SELECT id FROM field_estimate_shares WHERE id=? AND estimate_id=? AND workspace_id=? AND project_id=?', [shareId, est.id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Share not found');
  await q('DELETE FROM field_estimate_shares WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id), estimate_id: Number(est.id), revoked: true };
}

async function grantFor(scope, estimateId) {
  // The caller is the grantee. The owner's project is on the row, so the read stays scoped to that grant.
  return one('SELECT * FROM field_estimate_shares WHERE estimate_id=? AND grantee_workspace_id=? AND grantee_project_id=? AND project_id > 0', [estimateId, scope.workspaceId, scope.projectId]);
}

export async function readShared(scope, estimateId) {
  const grant = await grantFor(scope, idOf(estimateId, 'Estimate'));
  if (!grant) fail(404, 'Estimate not found');
  const est = await one('SELECT id, name, kind, status, revision, totals FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [grant.estimate_id, grant.workspace_id, grant.project_id]);
  if (!est) fail(404, 'Estimate not found');
  const areas = await q('SELECT id, name, kind, parent_id FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [est.id, grant.workspace_id, grant.project_id]);
  const items = await q('SELECT id, kind, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [est.id, grant.workspace_id, grant.project_id]);
  const show = Number(grant.show_totals) === 1;
  const estimate = { id: Number(est.id), name: est.name, kind: est.kind, status: est.status, revision: Number(est.revision), show_totals: show };
  if (show) estimate.totals = jsonOf(est.totals, null);
  return {
    access: grant.access,
    estimate,
    areas: areas.map((a) => ({ id: Number(a.id), name: a.name, kind: a.kind, parent_id: a.parent_id == null ? null : Number(a.parent_id) })),
    items: items.map((it) => { const d = jsonOf(it.data, {}); return { id: Number(it.id), kind: it.kind, description: d.description || '', quantity: d.quantity ?? null, unit: d.unit || '' }; }),
  };
}

export async function copyShared(scope, input = {}) {
  const grant = await grantFor(scope, idOf(input.id ?? input.estimate_id, 'Estimate'));
  if (!grant) fail(404, 'Estimate not found');
  if (grant.access !== 'revise') fail(403, 'This share is read only.');
  const jobId = idOf(input.job_id, 'Job');
  return tx(async (db) => {
    const job = await db.get('SELECT id, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
    if (!job || job.archived_at) fail(404, 'Job not found');
    await requireJobAccess(scope, job.id, 'Job not found');
    const n = await db.get('SELECT COUNT(*) AS n FROM field_estimates WHERE job_id=? AND workspace_id=? AND deleted_at IS NULL', [job.id, scope.workspaceId]);
    if (Number(n.n) >= 50) fail(409, 'This job already has 50 estimates.');
    const src = await db.get('SELECT * FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [grant.estimate_id, grant.workspace_id, grant.project_id]);
    if (!src) fail(404, 'Estimate not found');
    const made = await db.run('INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, audit, audit_rules, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, src.name, src.kind, 'draft', 1, JSON.stringify(jsonOf(src.layout, {})), JSON.stringify(jsonOf(src.totals, {})), JSON.stringify(jsonOf(src.audit, [])), src.audit_rules == null ? null : JSON.stringify(jsonOf(src.audit_rules, null)), scope.userId ?? null]);
    const id = Number(made.insertId);
    const areas = await db.all('SELECT * FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [src.id, grant.workspace_id, grant.project_id]);
    const areaMap = new Map();
    for (const a of areas) {
      const ins = await db.run('INSERT INTO field_estimate_areas (workspace_id, project_id, estimate_id, parent_id, kind, name, measure_id, geometry, quantities, sort_order, stair_type) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, id, null, a.kind, a.name, null, JSON.stringify(jsonOf(a.geometry, {})), JSON.stringify(jsonOf(a.quantities, {})), a.sort_order, a.stair_type || null]);
      areaMap.set(Number(a.id), Number(ins.insertId));
    }
    // A child can sort before its parent. The parent id is filled in after every area exists.
    for (const a of areas) {
      if (a.parent_id == null) continue;
      const parent = areaMap.get(Number(a.parent_id));
      const copyId = areaMap.get(Number(a.id));
      if (parent == null || copyId == null) continue;
      await db.run('UPDATE field_estimate_areas SET parent_id=? WHERE id=? AND workspace_id=? AND project_id=?', [parent, copyId, scope.workspaceId, scope.projectId]);
    }
    const items = await db.all('SELECT * FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [src.id, grant.workspace_id, grant.project_id]);
    for (const it of items) {
      const data = jsonOf(it.data, {});
      delete data.catalog_id;
      delete data.catalog_price_id;
      const areaId = it.area_id == null ? null : (areaMap.get(Number(it.area_id)) ?? null);
      await db.run('INSERT INTO field_estimate_items (workspace_id, project_id, estimate_id, area_id, catalog_id, kind, sort_order, data, totals) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, id, areaId, null, it.kind, it.sort_order, JSON.stringify(data), it.totals ? JSON.stringify(jsonOf(it.totals, null)) : null]);
    }
    await writeLog(db, scope, job.id, 'estimate', `Estimate #${id} copied from a shared estimate`);
    return { id, job_id: Number(job.id), name: src.name, status: 'draft' };
  });
}
