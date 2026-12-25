// src/field/crew-docs.js - Roofr walk lane L4 (RX-w4-39; migration 346): a crew's papers on the Crews page. A name, where the paper is
// kept (a link or a note; no file is uploaded here) and an optional expiry day, with a plain "expires soon" and "expired" flag.
// The Crews page has no plan gate. Writing needs jobs.edit (checked by the caller); a crew is looked up inside its workspace and project.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';
import { writeLog } from './store.js';

export const SOON_DAYS = 30;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Pure. 'none' (no expiry day), 'ok', 'soon' (within SOON_DAYS, today included) or 'expired' (before today).
export function docStatus(expiresOn, today) {
  const e = expiresOn ? String(expiresOn instanceof Date ? expiresOn.toISOString() : expiresOn).slice(0, 10) : '';
  if (!e) return 'none';
  if (e < today) return 'expired';
  const days = Math.round((Date.parse(`${e}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
  return days <= SOON_DAYS ? 'soon' : 'ok';
}
// Pure. The add form -> a row; throws a 400.
export function docInput(b = {}) {
  const name = str(b.name, { max: 120, min: 1, label: 'Name' });
  const reference = str(b.reference, { max: 500, label: 'Where it is kept' });
  const raw = String(b.expires_on ?? '').trim();
  if (raw && (!DATE.test(raw) || new Date(`${raw}T00:00:00Z`).toISOString().slice(0, 10) !== raw)) fail(400, 'The expiry must be a date');
  return { name, reference, expires_on: raw || null };
}
async function crewOf(scope, id) {
  const c = await one('SELECT id, name FROM field_crews WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Crew'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Crew not found');
  return c;
}
export async function addCrewDoc(scope, b) {
  const crew = await crewOf(scope, b.crew_id); const d = docInput(b);
  const r = await q('INSERT INTO field_crew_documents (workspace_id, project_id, crew_id, name, reference, expires_on, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, crew.id, d.name, d.reference, d.expires_on, scope.userId ?? null]);
  await writeLog({ run: q }, scope, null, 'work_order', `Crew "${crew.name}": paper "${d.name}" added${d.expires_on ? `, expires ${d.expires_on}` : ''}`, { source: 'app' });
  return { id: Number(r.insertId), crew_id: Number(crew.id) };
}
export async function removeCrewDoc(scope, b) {
  const id = idOf(b.doc_id ?? b.id, 'Paper');
  const r = await q('DELETE FROM field_crew_documents WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Paper not found');
  return { id };
}
// Every paper of the project's crews, keyed by crew id, soonest expiry first (no expiry last).
export async function docsByCrew(scope, today) {
  const rows = await q('SELECT * FROM field_crew_documents WHERE workspace_id=? AND project_id=? ORDER BY expires_on IS NULL, expires_on, id LIMIT 2000', [scope.workspaceId, scope.projectId]);
  const out = {};
  for (const r of rows) (out[Number(r.crew_id)] = out[Number(r.crew_id)] || []).push({ id: Number(r.id), name: r.name, reference: r.reference || '', expires_on: r.expires_on ? new Date(r.expires_on).toISOString().slice(0, 10) : '', status: docStatus(r.expires_on, today) });
  return out;
}
