// Harness Stage 4 — tenant dress rehearsal mechanics (ladder V140/V292).
// The dress rehearsal is one workspace run exactly as a customer gets it:
// a REAL fresh tenant (own owner user, own project, plan bundle) created by
// an owner from their home workspace, marked as a rehearsal on its own
// settings record, with a readiness checklist read from its real state —
// constitution, seats, bound keys, Brain sources, agent packages — never
// from the rehearsal's intentions. Teardown closes the rehearsal: every API
// key in the tenant is revoked and the record is marked closed; data is
// never deleted (repo discipline: history is annotated, not erased).
//
// Authority: creation requires an owner membership in the home workspace;
// status/teardown additionally require the caller to be the recorded
// creator. A workspace that is not the caller's rehearsal is simply not
// found through this surface — tenant isolation by invisibility.

import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { createWorkspaceWithOwner, randomPassword } from '../auth.js';
import { memberOf, listSeats } from './seats.js';
import { getConstitution } from './constitution.js';
import { config } from '../config.js';

export const rehearsalEnabled = () => !!config.harness?.seats;

const err = (code, message) => Object.assign(new Error(message), { code });
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

async function workspaceSettings(workspaceId) {
  const ws = await one('SELECT id, name, settings FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  if (!ws) return null;
  return { ws, settings: parseJson(ws.settings) || {} };
}

async function writeRehearsalMark(workspaceId, mark) {
  const found = await workspaceSettings(workspaceId);
  if (!found) throw err('not_found', 'workspace not found');
  const settings = { ...found.settings, rehearsal: mark };
  await q('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(settings), Number(workspaceId)]);
  return settings;
}

async function requireHomeOwner(actor) {
  if (!actor?.user_id || !actor?.workspace_id) throw err('seat_forbidden', 'A home workspace owner is required.');
  const member = await memberOf(Number(actor.workspace_id), Number(actor.user_id)).catch(() => null);
  if (!member || member.role !== 'owner') throw err('seat_forbidden', 'Rehearsal tenants are created by a workspace owner.');
  return member;
}

// Resolve the caller's rehearsal or refuse invisibly: the workspace must be
// marked as a rehearsal AND recorded as created by this caller.
async function requireOwnRehearsal(workspaceId, actor) {
  const found = await workspaceSettings(workspaceId);
  const mark = found?.settings?.rehearsal;
  if (!found || !mark?.is_rehearsal || Number(mark.created_by_user_id) !== Number(actor?.user_id)) {
    throw err('not_found', 'Rehearsal workspace not found.');
  }
  return { ws: found.ws, settings: found.settings, mark };
}

export async function createRehearsalWorkspace({ actor, name = null, plan = 'agency', templateSlug = null } = {}) {
  if (!rehearsalEnabled()) throw err('seats_disabled', 'Rehearsal tenants ride HARNESS_SEATS, which is off.');
  await requireHomeOwner(actor);
  const label = String(name || 'Dress Rehearsal').slice(0, 120);
  const stamp = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
  const email = `rehearsal+${stamp}@example.com`;
  // The rehearsal owner is a fresh user, exactly like a customer signup. Its
  // password is generated and discarded — the rehearsal is driven through
  // the harness surfaces by its creator, and a real login for the rehearsal
  // owner is set through the normal owner password flow if ever needed.
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    workspaceName: label, email, password: randomPassword(24), name: `${label} (owner)`, plan,
  });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Rehearsal Project', `rehearsal-${stamp}.example`]);
  const mark = {
    is_rehearsal: true,
    created_by_user_id: Number(actor.user_id),
    created_from_workspace_id: Number(actor.workspace_id),
    template_slug: templateSlug ? String(templateSlug).slice(0, 120) : null,
    created_at: new Date().toISOString(),
    closed_at: null, closed_by_user_id: null,
  };
  await writeRehearsalMark(workspaceId, mark);
  return {
    workspace_id: Number(workspaceId), owner_user_id: Number(userId), owner_email: email,
    project_id: Number(p.insertId), template_slug: mark.template_slug,
    note: 'The rehearsal owner password was generated and discarded; drive the rehearsal through the harness surfaces, or set a login through the normal owner password flow.',
  };
}

export async function rehearsalStatus(workspaceId, { actor } = {}) {
  const { ws, mark } = await requireOwnRehearsal(workspaceId, actor);
  const wsId = Number(workspaceId);
  const projects = await q('SELECT id FROM projects WHERE workspace_id = ?', [wsId]);
  const firstProject = projects[0]?.id ?? null;
  let constitution = null;
  if (firstProject != null) {
    const c = await getConstitution(wsId, Number(firstProject)).catch(() => null);
    if (c) constitution = { version: c.version, source: c.source, ratified: c.source === 'owner' };
  }
  const seats = await listSeats(wsId).catch(() => []);
  const keys = await q('SELECT scopes, revoked_at FROM api_keys WHERE workspace_id = ?', [wsId]).catch(() => []);
  const boundKeys = keys.filter((k) => !k.revoked_at && String(k.scopes || '').includes('seat:')).length;
  const sources = await q('SELECT COUNT(*) AS c FROM brain_sources WHERE workspace_id = ?', [wsId]).catch(() => [{ c: 0 }]);
  const packages = await q('SELECT COUNT(*) AS c FROM va_agent_packages WHERE workspace_id = ?', [wsId]).catch(() => [{ c: 0 }]);
  const checklist = {
    projects: projects.length,
    constitution,
    seats: seats.length,
    seat_profiles: seats.filter((s) => s.profile).length,
    keys: keys.filter((k) => !k.revoked_at).length,
    keys_bound: boundKeys,
    brain_sources: Number(sources[0]?.c || 0),
    agent_packages: Number(packages[0]?.c || 0),
    template_slug: mark.template_slug,
    template_applied: Number(packages[0]?.c || 0) > 0,
  };
  return {
    workspace_id: wsId, name: ws.name, is_rehearsal: true,
    closed: !!mark.closed_at, closed_at: mark.closed_at,
    created_at: mark.created_at, created_from_workspace_id: mark.created_from_workspace_id,
    checklist,
  };
}

export async function teardownRehearsal(workspaceId, { actor } = {}) {
  const found = await workspaceSettings(workspaceId);
  const mark = found?.settings?.rehearsal;
  if (!found || !mark?.is_rehearsal) throw err('not_a_rehearsal', 'That workspace is not a rehearsal tenant — teardown through this path is refused.');
  if (Number(mark.created_by_user_id) !== Number(actor?.user_id)) throw err('not_found', 'Rehearsal workspace not found.');
  if (mark.closed_at) throw err('already_closed', 'This rehearsal is already closed.');
  const wsId = Number(workspaceId);
  const revoked = await q('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND revoked_at IS NULL', [wsId]);
  const closedMark = { ...mark, closed_at: new Date().toISOString(), closed_by_user_id: Number(actor.user_id) };
  await writeRehearsalMark(wsId, closedMark);
  await q('UPDATE workspaces SET name = ? WHERE id = ?', [`REHEARSAL CLOSED — ${String(found.ws.name).slice(0, 160)}`, wsId]);
  return { workspace_id: wsId, closed: true, closed_at: closedMark.closed_at, keys_revoked: Number(revoked.affectedRows || 0) };
}
