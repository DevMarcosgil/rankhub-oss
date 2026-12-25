// D-A3-093: immutable run membership in the existing trash journal. A marker
// holds contact IDs and delete revisions only, not an export of contact data.
export const BULK_CONTACT_TRASH_KIND = 'bulk-contacts';
const positiveId = (n) => Number.isSafeInteger(n) && n > 0;
const fail = (statusCode, message) => { throw Object.assign(new Error(message), { crm: true, statusCode }); };
export function contactDeleteRevisions(payload) {
  if (!payload) return null;
  try {
    const { version, contacts } = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (version !== 1 || !Array.isArray(contacts) || contacts.length > 1000) return null;
    const revisions = new Map();
    for (const { id, revision } of contacts) {
      if (!positiveId(id) || !positiveId(revision) || revisions.has(id)) return null;
      revisions.set(id, revision);
    }
    return revisions;
  } catch { return null; }
}

export async function readBulkContactRun(db, scope, runId) {
  const value = typeof runId === 'string' && /^\d+$/.test(runId) ? Number(runId) : runId;
  if (!positiveId(value)) fail(400, 'Bulk run is invalid');
  const run = await db.get(`SELECT r.id, r.created_at, r.changed, t.payload FROM crm_bulk_runs r
    LEFT JOIN crm_trash t ON t.workspace_id=r.workspace_id AND t.project_id=r.project_id
      AND t.entity_id=r.id AND t.kind=?
    WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND r.object_kind='contact' AND r.op='delete'
    LIMIT 1`, [BULK_CONTACT_TRASH_KIND, value, scope.workspaceId, scope.projectId]);
  if (!run) fail(404, 'Bulk contact delete run not found');
  const revisions = contactDeleteRevisions(run.payload);
  return { id: Number(run.id), createdAt: run.created_at, changed: Number(run.changed), revisions };
}

export function sameContactDeletion(revisions, contact) {
  const expected = revisions?.get(Number(contact.id));
  return expected !== undefined && expected === Number(contact.revision);
}
