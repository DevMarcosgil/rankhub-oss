import { one } from '../db.js';
import { fail, idOf } from './store.js';

export async function validateOffice(db, scope, id, previous) {
  if (!id || Number(id) === Number(previous)) return;
  const office = await db.get('SELECT id FROM workspace_locations WHERE id=? AND workspace_id=? AND active=1 FOR UPDATE', [id, scope.workspaceId]);
  if (!office) fail(404, 'Active office not found.');
}

export async function setProductOffice(db, scope, productId, raw, previous) {
  if (raw === undefined) return;
  const officeId = raw === '' || raw == null ? null : idOf(raw, 'Office');
  await validateOffice(db, scope, officeId, previous);
  await db.run('UPDATE crm_products SET location_id=? WHERE id=? AND workspace_id=? AND project_id=?', [officeId, productId, scope.workspaceId, scope.projectId]);
}

export async function documentOffice(scope, doc, db = { get: one }) {
  if (doc.field_job_id) {
    const job = await db.get('SELECT location_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [doc.field_job_id, scope.workspaceId, scope.projectId]);
    return job?.location_id ?? null;
  }
  const contact = await db.get('SELECT location_id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [doc.contact_id, scope.workspaceId, scope.projectId]);
  return contact?.location_id ?? null;
}

export async function pickerOffice(scope, documentId) {
  if (!documentId) return null;
  const doc = await one('SELECT field_job_id,contact_id FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
  if (!doc) fail(404, 'Document not found.');
  return documentOffice(scope, doc);
}

export function requireProductOffice(product, office) {
  if (product?.location_id != null && Number(product.location_id) !== Number(office)) fail(400, 'This product belongs to a different office. Select an item for this record.');
}

export async function checkDocumentOffices(db, scope, doc) {
  const office = await documentOffice(scope, doc, db);
  const row = await db.get(`SELECT p.location_id FROM crm_document_lines l
    JOIN crm_products p ON (p.id=l.product_id OR (p.id=l.catalog_item_id AND l.catalog_source='crm'))
      AND p.project_id=l.project_id AND p.workspace_id=l.workspace_id
    WHERE l.document_id=? AND l.workspace_id=? AND l.project_id=? AND p.location_id IS NOT NULL
      AND NOT (p.location_id <=> ?)
    UNION ALL
    SELECT f.location_id FROM crm_document_lines l JOIN field_catalog f ON f.id=l.catalog_item_id
      AND l.catalog_source='field' AND f.project_id=l.project_id AND f.workspace_id=l.workspace_id
    WHERE l.document_id=? AND l.workspace_id=? AND l.project_id=? AND f.location_id IS NOT NULL
      AND NOT (f.location_id <=> ?) LIMIT 1`, [doc.id, scope.workspaceId, scope.projectId, office, doc.id, scope.workspaceId, scope.projectId, office]);
  if (row) fail(400, 'A product on this draft belongs to a different office. Replace or remove the line before issuing it.');
}
