// src/field/order-copy.js - Roofr walk lane L4 (RX-w4-24, 26): copy a material order, and the recent jobs a new order can start from.
// A copy is a new draft on the same job with the same lines and delivery choices; what the supplier said (their order number,
// sent/confirmed/received times) and the PO number are not copied. Starting an order from a job goes through /field/order?job=.
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { requireJobAccess, filterByJob } from './job-access.js';
import { writeLog } from './store.js';
import { notTrashed } from './schema-probe.js';
import { features } from './settings.js';

export const RECENT_JOBS = 25;
export async function duplicateOrder(scope, input) {
  const id = idOf(input.order_id ?? input.order, 'Order');
  const first = await q('SELECT job_id FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!first[0]) fail(404, 'Material order not found');
  await requireJobAccess(scope, first[0].job_id, 'Material order not found');
  return tx(async (db) => {
    const o = await db.get('SELECT * FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!o) fail(404, 'Material order not found');
    const keepCharges = (await features(scope.workspaceId, db))['jobs.material_order_charges'];
    const r = await db.run(`INSERT INTO field_material_orders (workspace_id, project_id, proposal_id, job_id, measure_id, status, note, created_by, template_id, option_key, source_hash, source_status,
      delivery_mode, delivery_address, contact_user_id, contact_method, delivery_window, notes_to_supplier, show_costs, purchase_tax_pct, delivery_fee_cents, delivery_fee_supplier) VALUES (?,?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [scope.workspaceId, scope.projectId, o.proposal_id, o.job_id, o.measure_id, o.note || '', scope.userId || null, o.template_id, o.option_key, o.source_hash, o.source_status,
      o.delivery_mode || 'job_site', o.delivery_address || '', o.contact_user_id, o.contact_method || 'phone', o.delivery_window || '', o.notes_to_supplier, o.show_costs ? 1 : 0,
      keepCharges ? o.purchase_tax_pct : 0, keepCharges ? o.delivery_fee_cents : 0, keepCharges ? o.delivery_fee_supplier : '']);
    const newId = Number(r.insertId);
    await db.run(`INSERT INTO field_material_order_lines (workspace_id, order_id, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded)
      SELECT workspace_id, ?, position, supplier, name, sku, qty, signed_qty, unit, unit_cost_cents, catalog_id, catalog_identity_recorded FROM field_material_order_lines WHERE order_id=? AND workspace_id=? ORDER BY position, id`, [newId, id, scope.workspaceId]);
    const n = await db.get('SELECT COUNT(*) AS n FROM field_material_order_lines WHERE order_id=? AND workspace_id=?', [newId, scope.workspaceId]);
    await writeLog(db, scope, o.job_id, 'update_job', `Material order MO-${newId} copied from MO-${id} (draft, ${Number(n.n)} line${Number(n.n) === 1 ? '' : 's'})`, { source: 'app' });
    return { id: newId, order_id: newId, copied_from: id, job_id: Number(o.job_id), status: 'draft', lines: Number(n.n) };
  });
}
// The newest jobs of this project the viewer may see, for the "+ Material order" picker.
export async function recentJobs(scope, limit = RECENT_JOBS) {
  const trash = await notTrashed('');
  const rows = await q(`SELECT id, job_code, address FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${trash} ORDER BY id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
  return (await filterByJob(scope, rows, 'id')).slice(0, limit).map(r => ({ id: Number(r.id), job_code: r.job_code, address: r.address || '' }));
}
