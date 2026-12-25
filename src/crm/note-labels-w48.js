// src/crm/note-labels-w48.js - GHL parity W4.7 lane H (D-A3-099, part): a colour label on a contact note (flag CRM_NOTE_LABELS, default off).
// The author or an owner/admin sets it, as for editing a note. Colour names only, never free text, so a label cannot carry markup.
// Not built: company association, attachments, filter by association (see MASTER-LIST).
import { q } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import { config } from '../config.js';

export const noteLabelsOn = () => config.crm?.noteLabels === true;
export const NOTE_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'];
export const cleanColor = (v) => { const s = String(v ?? '').trim().toLowerCase(); return NOTE_COLORS.includes(s) ? s : ''; };

export async function setNoteLabel(scope, input) {
  if (!noteLabelsOn()) fail(404, 'Not available');
  const color = String(input.color ?? '').trim() === '' ? '' : cleanColor(input.color);
  if (String(input.color ?? '').trim() !== '' && !color) fail(400, `Choose one of: ${NOTE_COLORS.join(', ')}, or none`);
  return tx(async (db) => {
    const n = await db.get('SELECT n.id, n.contact_id, n.actor_id, n.is_private FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id AND c.workspace_id=n.workspace_id WHERE n.id=? AND n.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL FOR UPDATE', [idOf(input.note_id, 'Note'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Note not found');
    const manager = ['owner', 'admin'].includes(scope.role);
    if (!manager && n.actor_id !== (scope.userId ?? -1)) fail(403, 'Only the author or an admin can label this note');
    await db.run('UPDATE crm_notes SET label_color=? WHERE id=? AND workspace_id=?', [color, n.id, scope.workspaceId]);
    await activity(db, scope, 'note.labelled', n.contact_id, `Note #${n.id} label ${color || 'cleared'}`);
    return { id: Number(n.id), color };
  });
}
// The colour of each note id (own project and workspace only), for pages that list notes.
export async function labelsFor(scope, ids) {
  const list = [...new Set(ids.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))];
  if (!list.length) return new Map();
  const rows = await q(`SELECT n.id, n.label_color FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id AND c.workspace_id=n.workspace_id WHERE n.workspace_id=? AND c.project_id=? AND n.id IN (${list.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...list]);
  return new Map(rows.map((r) => [Number(r.id), r.label_color || '']));
}
