// References from a page to store products and webinars: each must belong to the same workspace and project.
export async function verifyExtraRefs(db, scope, refs) {
  const missing = [];
  for (const id of refs.products || []) {
    if (!await db.get('SELECT id FROM site_products WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(id), scope.workspaceId, scope.projectId])) missing.push('product');
  }
  for (const id of refs.webinars || []) {
    if (!await db.get('SELECT id FROM site_webinars WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(id), scope.workspaceId, scope.projectId])) missing.push('webinar');
  }
  return missing;
}
