// src/field/workspace-profile.js — lane I: the workspace_profile row (migration 331). Leaf module (db only) so team.js and
// catalog.js can read it without an import cycle. Saves live in settings-i.js.
import { q, one } from '../db.js';
import { folderList } from './job-folder-rules.js';

const CACHE_MS = 15000;
const cache = new Map(); // workspaceId -> { at, row }
export const clearProfileCache = (workspaceId) => { if (workspaceId == null) cache.clear(); else cache.delete(Number(workspaceId)); };
export const PROFILE_DEFAULTS = { units: 'imperial', currency: 'USD', country: 'US', proposal_rep_signature: null, limit_costing_to_managers: 0, team_seat_cap: null, catalog_default_waste_pct: 0, catalog_default_tax_pct: 0, proposal_profit_type: 'margin', proposal_default_rate_bp: null, proposal_min_rate_bp: null, job_card_title: 'job', default_job_folders: [] };

// db: a transaction handle. Pass it from inside a transaction so the read uses that connection, not a second pooled one.
// A read through db is never cached: its snapshot can be older than a Settings save that already cleared the cache.
export async function getProfile(workspaceId, { fresh = false, db = null } = {}) {
  const id = Number(workspaceId);
  const hit = cache.get(id);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  const r = db ? await db.get('SELECT * FROM workspace_profile WHERE workspace_id=?', [id]) : await one('SELECT * FROM workspace_profile WHERE workspace_id=?', [id]);
  const row = r ? { ...r, limit_costing_to_managers: Number(r.limit_costing_to_managers), team_seat_cap: r.team_seat_cap == null ? null : Number(r.team_seat_cap),
    catalog_default_waste_pct: Number(r.catalog_default_waste_pct), catalog_default_tax_pct: Number(r.catalog_default_tax_pct),
    proposal_profit_type: r.proposal_profit_type === 'markup' ? 'markup' : 'margin', proposal_default_rate_bp: r.proposal_default_rate_bp == null ? null : Number(r.proposal_default_rate_bp), proposal_min_rate_bp: r.proposal_min_rate_bp == null ? null : Number(r.proposal_min_rate_bp),
    // Roofr L5 (migration 498): card title choice and the folders every new job gets.
    job_card_title: r.job_card_title === 'customer' ? 'customer' : 'job', default_job_folders: folderList(r.default_job_folders) } : { workspace_id: id, ...PROFILE_DEFAULTS };
  if (!db) cache.set(id, { at: Date.now(), row });
  return row;
}
export async function seatsUsed(workspaceId) {
  const a = await one('SELECT COUNT(*) AS n FROM users WHERE workspace_id=? AND deactivated_at IS NULL', [workspaceId]);
  const p = await one('SELECT COUNT(*) AS n FROM workspace_invitations WHERE workspace_id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()', [workspaceId]);
  return Number(a.n) + Number(p.n);
}
export { q };
