// A batch is a saved group of catalog items. Favourites are per user (field_catalog_favourites):
// "from favourites" copies the items this user marked in this project. No price is stored on a batch.
import { q } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { favouriteCatalogIds } from './catalog.js';

const yes = (v) => v === true || v === 1 || v === '1' || v === 'yes';

export async function listBatches(scope) {
  const rows = await q('SELECT id, name, created_at FROM field_catalog_batches WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const items = await q(`SELECT batch_id, catalog_id, sort_order FROM field_catalog_batch_items WHERE workspace_id=? AND project_id=? AND batch_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order, id`, [scope.workspaceId, scope.projectId, ...ids]);
  const by = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), name: r.name, catalog_ids: [] }]));
  for (const it of items) by.get(Number(it.batch_id))?.catalog_ids.push(Number(it.catalog_id));
  return [...by.values()];
}

export async function readBatch(scope, batchId) {
  const id = idOf(batchId, 'Batch');
  const row = await q('SELECT id, name FROM field_catalog_batches WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row.length) return null;
  return { id: Number(row[0].id), name: row[0].name, catalog_ids: await batchCatalogIds(scope, id) };
}

export async function batchCatalogIds(scope, batchId) {
  const rows = await q('SELECT catalog_id FROM field_catalog_batch_items WHERE batch_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [batchId, scope.workspaceId, scope.projectId]);
  return rows.map((r) => Number(r.catalog_id));
}

async function resolveCatalogIds(scope, input, existingIds) {
  let ids = [];
  if (yes(input.from_favourites)) {
    ids = await favouriteCatalogIds(scope);
  } else if (input.catalog_id != null || input.catalog_ids != null) {
    ids = [].concat(input.catalog_id ?? input.catalog_ids ?? []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
  } else if (existingIds) {
    return existingIds;
  }
  if (!ids.length) fail(400, 'This batch has no items. Mark a favourite, or choose catalog items.');
  const owned = await q(`SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1 AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  const ok = new Set(owned.map((r) => Number(r.id)));
  const keep = ids.filter((id) => ok.has(id));
  if (!keep.length) fail(404, 'Those catalog items are not in this project.');
  return keep;
}

async function replaceBatchItems(db, scope, batchId, keep) {
  await db.run('DELETE FROM field_catalog_batch_items WHERE batch_id=? AND workspace_id=? AND project_id=?', [batchId, scope.workspaceId, scope.projectId]);
  for (let i = 0; i < keep.length; i++) {
    await db.run('INSERT INTO field_catalog_batch_items (workspace_id, project_id, batch_id, catalog_id, sort_order) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, batchId, keep[i], i]);
  }
}

export async function saveBatch(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Batch name' });
  const editing = input.id != null && input.id !== '';
  if (!editing) {
    const keep = await resolveCatalogIds(scope, input);
    return tx(async (db) => {
      const r = await db.run('INSERT INTO field_catalog_batches (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null]);
      const batchId = Number(r.insertId);
      await replaceBatchItems(db, scope, batchId, keep);
      return { id: batchId, name, catalog_ids: keep };
    });
  }
  const id = idOf(input.id, 'Batch');
  // New items are checked before the transaction: resolveCatalogIds reads through the pool, which can hang with 6+ open
  // transactions (6-connection pool). An edit that names no items keeps the batch's own list, read inside.
  const named = yes(input.from_favourites) || input.catalog_id != null || input.catalog_ids != null;
  const picked = named ? await resolveCatalogIds(scope, input) : null;
  return tx(async (db) => {
    const cur = await db.get('SELECT id, name FROM field_catalog_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Batch not found');
    const keep = picked ?? (await db.all('SELECT catalog_id FROM field_catalog_batch_items WHERE batch_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [id, scope.workspaceId, scope.projectId])).map((r) => Number(r.catalog_id));
    await db.run('UPDATE field_catalog_batches SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, id, scope.workspaceId, scope.projectId]);
    await replaceBatchItems(db, scope, id, keep);
    return { id, name, catalog_ids: keep };
  });
}

export async function deleteBatch(scope, input = {}) {
  if (!yes(input.confirm)) fail(400, 'Tick confirm to delete this batch.');
  const id = idOf(input.id, 'Batch');
  return tx(async (db) => {
    const cur = await db.get('SELECT id, name FROM field_catalog_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Batch not found');
    await db.run('DELETE FROM field_catalog_batch_items WHERE batch_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM field_catalog_batches WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    return { id, deleted: true, name: cur.name };
  });
}
