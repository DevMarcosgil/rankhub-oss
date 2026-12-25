// W6.2 D-A6-037: bulk actions on the product list. Select products, then archive, restore, delete, set taxable or not, or add them to
// a manual collection, in one request. Every id is checked against the signed-in workspace and project first: one id that is not
// yours refuses the whole request with the same "not found" answer, and nothing is changed. A delete only removes products that were
// never used on a document, an order or a payment link; the rest are kept and listed back.
import { tx, fail, idOf, activity } from './store.js';
import { BULK_ACTIONS, bulkIds } from './pay-w62-math.js';

export async function bulkProducts(scope, input) {
  const action = String(input.bulk || input.bulk_action || '');
  if (!BULK_ACTIONS.includes(action)) fail(400, `Choose one of: ${BULK_ACTIONS.join(', ')}`);
  const ids = bulkIds(input.product_ids);
  if (!ids) fail(400, 'Select between 1 and 200 products');
  if (action === 'delete' && !['1', 'true', 'on', true, 1].includes(input.confirm)) fail(400, 'Deleting products needs confirm=1');
  return tx(async (db) => {
    const marks = ids.map(() => '?').join(',');
    const rows = await db.all(`SELECT id, name FROM crm_products WHERE workspace_id=? AND project_id=? AND id IN (${marks}) FOR UPDATE`, [scope.workspaceId, scope.projectId, ...ids]);
    if (rows.length !== ids.length) fail(404, 'A selected product was not found');
    const base = [scope.workspaceId, scope.projectId];
    let changed = 0; const skipped = [];
    if (action === 'archive') changed = (await db.run(`UPDATE crm_products SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${marks})`, [...base, ...ids])).affectedRows;
    else if (action === 'restore') changed = (await db.run(`UPDATE crm_products SET archived_at=NULL WHERE workspace_id=? AND project_id=? AND archived_at IS NOT NULL AND id IN (${marks})`, [...base, ...ids])).affectedRows;
    else if (action === 'taxable' || action === 'not_taxable') changed = (await db.run(`UPDATE crm_products SET taxable=? WHERE workspace_id=? AND project_id=? AND id IN (${marks})`, [action === 'taxable' ? 1 : 0, ...base, ...ids])).affectedRows;
    else if (action === 'collection') {
      const col = await db.get('SELECT id, kind FROM crm_store_collections WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.collection_id, 'Collection'), ...base]);
      if (!col) fail(404, 'Collection not found');
      if (col.kind !== 'manual') fail(409, 'A smart collection fills itself from its rule');
      const have = new Set((await db.all('SELECT product_id FROM crm_store_collection_items WHERE collection_id=? AND workspace_id=?', [col.id, scope.workspaceId])).map((r) => String(r.product_id)));
      let pos = Number((await db.get('SELECT COALESCE(MAX(position), -1) AS m FROM crm_store_collection_items WHERE collection_id=? AND workspace_id=?', [col.id, scope.workspaceId])).m) + 1;
      for (const id of ids) {
        if (have.has(String(id))) continue;
        await db.run('INSERT INTO crm_store_collection_items (workspace_id, project_id, collection_id, product_id, position) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, col.id, id, pos++]);
        changed++;
      }
    } else { // delete
      for (const r of rows) {
        const w = [scope.workspaceId, r.id];
        const used = Number((await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE workspace_id=? AND product_id=?', w)).n)
          + Number((await db.get('SELECT COUNT(*) AS n FROM crm_order_lines WHERE workspace_id=? AND product_id=?', w)).n)
          + Number((await db.get('SELECT COUNT(*) AS n FROM crm_pay_link_lines WHERE workspace_id=? AND product_id=?', w)).n);
        if (used > 0) { skipped.push(Number(r.id)); continue; }
        await db.run('DELETE FROM crm_store_collection_items WHERE workspace_id=? AND product_id=?', [scope.workspaceId, r.id]);
        await db.run('DELETE FROM crm_prices WHERE workspace_id=? AND project_id=? AND product_id=?', [scope.workspaceId, scope.projectId, r.id]);
        await db.run('DELETE FROM crm_product_images WHERE workspace_id=? AND project_id=? AND product_id=?', [scope.workspaceId, scope.projectId, r.id]);
        await db.run('DELETE FROM crm_products WHERE id=? AND workspace_id=? AND project_id=?', [r.id, scope.workspaceId, scope.projectId]);
        changed++;
      }
    }
    await activity(db, scope, 'product.bulk', Number(ids[0]), `${action}: ${changed} of ${ids.length}`);
    return { action, selected: ids.length, changed, skipped };
  });
}
