// Roofr L5 RX-w1-17: the Field job's Lead Source follows the project's managed lead-source list (crm_lead_sources, the CRM
// list owners and admins keep). field_jobs.lead_source stays free text, so nothing is migrated: a value that is not on the
// list still displays and is kept. This file only reads the list, merges it with the values jobs already carry, and seeds
// the standard roofing list when an owner or admin asks for it.
import { q } from '../db.js';
import { tx, activity } from '../crm/store.js';

// The standard list offered by the "Add standard sources" button. Never added by itself.
export const STANDARD_SOURCES = ['Referral', 'Website', 'Google', 'Facebook', 'Door knocking', 'Yard sign', 'Repeat customer', 'Insurance', 'Home show', 'Angi', 'Nextdoor', 'Yelp', 'Other', 'Unknown'];

// Names of the project's lead sources that are not archived, in the list's own order.
export async function managedNames(scope) {
  const rows = await q('SELECT name FROM crm_lead_sources WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY position, name', [scope.workspaceId, scope.projectId]);
  return rows.map(r => r.name);
}
// True when the project has no lead source row at all (an archived one counts: someone set the list up on purpose).
export async function listIsEmpty(scope) {
  const rows = await q('SELECT COUNT(*) AS n FROM crm_lead_sources WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return Number(rows[0]?.n || 0) === 0;
}

// Managed names first, then any other value a job carries (case-insensitive, one spelling each, list's spelling wins).
export function mergeOptions(managed, used = []) {
  const seen = new Set(); const out = [];
  for (const v of [...managed, ...[...used].sort((a, b) => String(a).localeCompare(String(b)))]) {
    const s = String(v ?? '').trim(); const k = s.toLowerCase();
    if (!s || seen.has(k)) continue; seen.add(k); out.push(s);
  }
  return out;
}

// Owner/admin only (the route gates it like the other lead-source actions). Adds the standard list when the project has no
// lead source yet; with any row present it adds nothing and says so.
export async function seedStandard(scope) {
  return tx(async db => {
    const n = (await db.get('SELECT COUNT(*) AS n FROM crm_lead_sources WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n;
    if (Number(n) > 0) return { added: 0, skipped: 'The project already has lead sources.' };
    let added = 0;
    for (const [i, name] of STANDARD_SOURCES.entries()) {
      const r = await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, i]);
      if (r.affectedRows) added += 1;
    }
    await activity(db, scope, 'lead_source.standard_added', null, `${added} standard lead sources`);
    return { added };
  });
}

// Where "Manage all sources" goes: the CRM contacts page, with the lead-source panel open.
export const manageHref = projectId => (Number.isInteger(Number(projectId)) && Number(projectId) > 0 ? `/crm/contacts?project=${Number(projectId)}&open=sources` : '');
