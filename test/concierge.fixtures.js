// test/concierge.fixtures.js — shared setup for test/concierge.*.test.js (not a test file: node --test runs *.test.js).
// One workspace with a realty project (the referrer) and a repair project (the provider), and a client in the realty
// project. Every name, email and address is a fake fixture.
import { q } from '../src/db.js';
import { createWorkspaceWithOwner, hashPassword } from '../src/auth.js';
import * as crm from '../src/crm/store.js';
import * as team from '../src/field/team.js';

export async function world({ plan = 'internal', email = 'owner@concierge.example' } = {}) {
  const tag = email.split('@')[0].replace(/[^a-z0-9]/gi, '').toLowerCase();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${tag}`, plan });
  // bookForDomain: "realty" in the domain makes the realty journey; the repair project follows the roofing journey.
  const realty = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Test Gil Realty', `testgilrealty-${tag}.example`])).insertId);
  const repair = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Test Property Repair', `testpropertyrepair-${tag}.example`])).insertId);
  const referrer = { workspaceId, projectId: realty, userId };
  const provider = { workspaceId, projectId: repair, userId };
  const client = await crm.createContactTx(referrer, { name: 'Pat Placeholder', email: 'pat@client.example', phone: '859-555-0100' });
  return { workspaceId, userId, realty, repair, referrer, provider, client: { ...client, id: Number(client.id) } };
}

// A second login in the workspace. permissions (field role keys) makes and assigns a field role; without it the login
// keeps the workspace fallback of its role (member: every field permission but admin; viewer: read-only).
export async function member(w, email, { role = 'member', permissions = null } = {}) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [w.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], role]);
  if (permissions) {
    const fr = await team.createRole(w.provider, { name: `Role ${email}`, permissions });
    await team.setUserRole(w.provider, { user_id: r.insertId, role_id: fr.id });
  }
  return Number(r.insertId);
}

export const baseMove = (w, extra = {}) => ({
  contact_id: w.client.id, to_project_id: w.repair, client_role: 'buyer', address: '100 Fixture Lane', city: 'Richmond', state: 'KY', zip: '40475',
  stage: 'post_inspection', closing_date: '2026-11-20', possession_date: '2026-11-21', ...extra,
});

// A move with one accepted multi request (one repair per line). Returns ids; the job exists after this.
export async function acceptedRequest(w, lines = 'Patch hall drywall\nRehang back door') {
  const moves = await import('../src/concierge/moves.js');
  const requests = await import('../src/concierge/requests.js');
  const { id } = await moves.referMove(w.referrer, baseMove(w));
  const r = await requests.fileRequest(w.referrer, { move_id: id, kind: 'multi', title: 'Before closing', items: lines });
  await requests.acceptRequest(w.provider, { request_id: r.id });
  const its = await q('SELECT id FROM concierge_request_items WHERE request_id=? ORDER BY seq', [r.id]);
  return { moveId: id, requestId: r.id, itemIds: its.map((i) => Number(i.id)) };
}
