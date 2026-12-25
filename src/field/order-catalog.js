import { fail } from '../crm/store.js';
import { checkFieldLines } from './catalog-offices.js';

// Pre-806 order rows have no catalog ID. A saved source template can identify a line even
// when two items share a name. Otherwise use a unique SKU, never the display name or price alone.
export async function resolveCatalogLines(db, scope, order, lines) {
  const legacy = lines.filter(l => !l.catalog_id && !Number(l.catalog_identity_recorded));
  if (legacy.length) {
    const template = order.template_id ? await db.get('SELECT items FROM field_order_templates WHERE id=? AND workspace_id=? AND project_id=?', [order.template_id, scope.workspaceId, scope.projectId]) : null;
    const source = typeof template?.items === 'string' ? JSON.parse(template.items) : template?.items || [];
    const skus = [...new Set(legacy.map(l => l.sku).filter(Boolean))];
    const matches = skus.length ? await db.all('SELECT id,sku FROM field_catalog WHERE workspace_id=? AND project_id=? AND sku IN (?)', [scope.workspaceId, scope.projectId, skus]) : [];
    const restricted = await db.get('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND location_id IS NOT NULL LIMIT 1', [scope.workspaceId, scope.projectId]);
    for (const line of legacy) {
      const original = source.filter(l => l.name === line.name && (l.sku || '') === (line.sku || '') && (l.unit || '') === (line.unit || ''));
      if (original.length === 1 && original[0].catalog_id) { line.catalog_id = original[0].catalog_id; continue; }
      const sameSku = line.sku ? matches.filter(m => String(m.sku).trim().toLowerCase() === String(line.sku).trim().toLowerCase()) : [];
      if (sameSku.length === 1) line.catalog_id = sameSku[0].id;
      else if (restricted) fail(409, `The original catalog item for "${line.name}" cannot be identified on this older order. Create a new order with the intended office catalog item to convert it.`);
    }
  }
  await checkFieldLines(db, scope, order.job_id, lines);
}
