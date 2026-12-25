// Files offered across jobs must be project-level and available to the team.
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { can } from './team.js';
import { lockProposalTemplate, checkRevision } from './templates.js';

const eligible = "job_id IS NULL AND archived_at IS NULL AND access IN ('team','customer') AND mime IN ('application/pdf','image/jpeg','image/png','image/heic','image/heif')";
export function templateFileIds(raw) {
  const ids = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(ids) ? [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))] : [];
}
export async function templateFileChoices(scope, template) {
  if (!(await can(scope, 'documents.view'))) return null;
  const ids = templateFileIds(template.file_document_ids);
  const available = await q('SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND '+eligible+' ORDER BY name, id LIMIT 500', [scope.workspaceId, scope.projectId]);
  const picked = ids.length ? await q('SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND '+eligible+' AND id IN ('+ids.map(()=>'?').join(',')+')', [scope.workspaceId, scope.projectId, ...ids]) : [];
  const names = new Map(picked.map(row => [Number(row.id), row.name]));
  return { selected: ids.map(id => ({ id, name: names.get(id) || 'Unavailable file' })), choices: available.filter(row => !ids.includes(Number(row.id))) };
}
export async function resolveTemplateFile(db, scope, id) {
  const doc = await db.get('SELECT * FROM field_documents WHERE workspace_id=? AND project_id=? AND '+eligible+' AND id=? LOCK IN SHARE MODE', [scope.workspaceId, scope.projectId, id]);
  if (!doc) fail(404, 'A template file is no longer available. Remove the unavailable file from the template before creating a proposal.');
  return doc;
}
export async function editTemplateFile(scope, input, add) {
  if (!(await can(scope, 'documents.view'))) fail(403, 'Viewing project files requires documents.view.');
  return tx(async db => {
    const tpl = await lockProposalTemplate(db, scope, input.template_id);
    checkRevision(tpl, input);
    const fileId = idOf(input.document_id, 'File');
    const ids = templateFileIds(tpl.file_document_ids);
    if (add) {
      await resolveTemplateFile(db, scope, fileId);
      if (ids.includes(fileId)) return { id: tpl.id, revision: tpl.revision };
      ids.push(fileId);
      const { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_TOTAL_BYTES, MAX_DOCUMENT_PHOTO_BYTES } = await import('./proposals.js');
      const { MAX_DOCUMENT_PHOTOS } = await import('./proposal-sections.js');
      const rows = await db.all('SELECT mime, size_bytes FROM field_documents WHERE workspace_id=? AND project_id=? AND '+eligible+' AND id IN ('+ids.map(()=>'?').join(',')+')', [scope.workspaceId, scope.projectId, ...ids]);
      if (rows.length !== ids.length) fail(409, 'Remove unavailable files before adding another file.');
      const pdfs = rows.filter(r => r.mime === 'application/pdf');
      if (pdfs.length > MAX_ATTACHMENTS || rows.length - pdfs.length > MAX_DOCUMENT_PHOTOS) fail(400, 'The template exceeds the proposal attachment limit.');
      if (rows.some(r => Number(r.size_bytes) > (r.mime === 'application/pdf' ? MAX_ATTACHMENT_BYTES : MAX_DOCUMENT_PHOTO_BYTES)) ||
          pdfs.reduce((sum, r) => sum + Number(r.size_bytes), 0) > MAX_ATTACHMENT_TOTAL_BYTES) fail(413, 'These files exceed the proposal size limit.');
    } else if (ids.includes(fileId)) ids.splice(ids.indexOf(fileId), 1);
    else return { id: tpl.id, revision: tpl.revision };
    await db.run('UPDATE field_templates SET file_document_ids=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [ids.length ? JSON.stringify(ids) : null, tpl.id, scope.workspaceId, scope.projectId]);
    return { id: tpl.id, revision: tpl.revision + 1 };
  });
}
