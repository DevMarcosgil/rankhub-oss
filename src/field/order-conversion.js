import { fail, idOf, tx } from '../crm/store.js';
import { createDocument, MAX_DOCUMENT_LINES, milliOf, ownedDoc, recompute, roundDiv } from '../crm/payments.js';
import { requireJobAccess } from './job-access.js';
import { notTrashed } from './schema-probe.js';
import { features } from './settings.js';
import { requirePerm } from './team.js';
import { writeLog } from './store.js';
import { insertFromMaterialOrder } from './work-orders.js';
import { resolveCatalogLines } from './order-catalog.js';

export async function convertMaterialOrder(scope, input) {
  const target = String(input.target);
  if (!['estimate', 'invoice', 'work_order'].includes(target)) fail(400, 'Choose an estimate, invoice or work order.');
  const orderId = idOf(input.material_order_id || input.order || input.order_id, 'Material order');
  const key = String(input.request_key || '').toLowerCase();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key)) fail(400, 'Reopen the material order to start a conversion.');
  await requirePerm(scope, 'money.view', 'Reading a material order');
  await requirePerm(scope, 'money.edit', 'Converting a material order');
  if (target === 'work_order') await requirePerm(scope, 'jobs.edit', 'Creating a work order');
  return tx(async db => {
    const order = await db.get('SELECT id,job_id,revision,template_id FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [orderId, scope.workspaceId, scope.projectId]);
    if (!order) fail(404, 'Material order not found');
    await requireJobAccess(scope, order.job_id, 'Material order not found', db);
    if (!(await features(scope.workspaceId, db))['jobs.material_order_conversion']) fail(409, 'Material order conversion is turned off in Company Settings.');
    const prior = await db.get('SELECT target,target_id FROM field_order_conversions WHERE workspace_id=? AND project_id=? AND order_id=? AND request_key=?', [scope.workspaceId, scope.projectId, orderId, key]);
    if (prior) {
      if (prior.target !== target) fail(409, 'This request was used for another document type. Reopen the order to start another draft.');
      return { target, id: Number(prior.target_id), job_id: Number(order.job_id) };
    }
    if (input.revision && Number(input.revision) !== Number(order.revision)) fail(409, 'The material order changed. Reload it before converting.');
    const job = await db.get(`SELECT id,contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${await notTrashed('')} FOR UPDATE`, [order.job_id, scope.workspaceId, scope.projectId]);
    if (!job) fail(404, 'Open job not found');
    const lines = await db.all('SELECT name,sku,supplier,qty,unit,unit_cost_cents,catalog_id,catalog_identity_recorded FROM field_material_order_lines WHERE order_id=? AND workspace_id=? AND qty>0 ORDER BY position,id', [orderId, scope.workspaceId]);
    if (!lines.length) fail(409, 'The material order has no lines with a positive quantity.');
    await resolveCatalogLines(db, scope, order, lines);
    const title = `${target === 'work_order' ? 'Work order' : target === 'estimate' ? 'Estimate' : 'Invoice'} from material order MO-${orderId}`;
    let draft;
    if (target === 'work_order') {
      draft = await insertFromMaterialOrder(db, scope, job, title, { id: orderId, lines });
    } else {
      if (!job.contact_id) fail(409, 'Add a customer to this job before creating an estimate or invoice.');
      if (lines.length > MAX_DOCUMENT_LINES) fail(400, `An estimate or invoice holds at most ${MAX_DOCUMENT_LINES} lines.`);
      draft = await createDocument(scope, { kind: target, title, contact_id: job.contact_id, field_job_id: job.id, tax_options: true }, db);
      const doc = await ownedDoc(db, scope, draft.id);
      for (const [position, line] of lines.entries()) {
        // Material-order prices are purchase costs. A zero markup leaves the staff draft editable.
        const qty = milliOf(line.qty);
        const cost = line.unit_cost_cents ?? 0;
        const subtotal = line.unit_cost_cents == null ? null : roundDiv(qty * BigInt(cost), 1000n).toString();
        await db.run(`INSERT INTO crm_document_lines (workspace_id,project_id,document_id,position,description,detail,unit,quantity_milli,unit_price_cents,cost_cents,profit_bp,sub_total_cents,catalog_item_id,catalog_source,taxable,line_total_cents)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,0)`, [scope.workspaceId, scope.projectId, draft.id, position, line.name, line.sku ? `SKU ${line.sku}` : '', line.unit || 'each', qty.toString(), cost, line.unit_cost_cents, subtotal == null ? null : 0, subtotal, line.catalog_id ?? null, line.catalog_id ? 'field' : null]);
      }
      await recompute(db, doc);
    }
    await db.run('INSERT INTO field_order_conversions (workspace_id,project_id,order_id,request_key,target,target_id) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, orderId, key, target, draft.id]);
    await writeLog(db, scope, job.id, 'update_job', `Created draft ${target.replace('_', ' ')} #${draft.id} from material order MO-${orderId} (${lines.length} lines).`, { source: 'app' });
    return { target, id: Number(draft.id), job_id: Number(job.id) };
  });
}
