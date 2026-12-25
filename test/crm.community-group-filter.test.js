// GoHighLevel parity W8.2 (communities): a smart list can filter contacts by community group membership (D-A4-139). Behind
// CRM_COMMUNITY_GROUP_FILTER (default off). Checked here: with the flag off the filter is refused and not offered in the field list;
// with it on, "is" and "is not" match on an active membership in this project only; another workspace and another project of the same
// workspace never match; a non-numeric value is refused. Runs against a real database. Every name and address below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const community = await import('../src/memberships/community.js');
const adv = await import('../src/crm/contact-filters.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.communityGroupFilter = false; await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); config.crm.communityGroupFilter = true; });

const ctx = { today: '2026-11-18', toUtc: (d) => new Date(`${d}T05:00:00Z`), dealSql: '', dealArgs: [] };

// Makes a project with a contact and a member linked to it, and an open group. Returns the ids.
async function tenant(email, name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${name}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  const group = await community.saveGroup(scope, { title: `${name} club`, access: 'open' });
  const contact = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [workspaceId, projectId, `${name} Contact`, `${name}@example.com`]);
  const member = await q('INSERT INTO mem_members (workspace_id, project_id, contact_id, display_name, email) VALUES (?,?,?,?,?)', [workspaceId, projectId, contact.insertId, name, `${name}@example.com`]);
  return { workspaceId, projectId, userId, scope, groupId: group.id, contactId: Number(contact.insertId), memberId: Number(member.insertId) };
}
async function joinActive(t, groupId, memberId) {
  await q("INSERT INTO mem_group_members (workspace_id, project_id, group_id, member_id, status) VALUES (?,?,?,?,'active')", [t.workspaceId, t.projectId, groupId, memberId]);
}
// Runs one filter the way a smart list does: the advanced filter's SQL added to a contact query in the project.
async function matches(t, op, value) {
  const groups = adv.normalizeAdv([[{ field: 'community_group', op, value: String(value) }]]);
  const r = adv.advSql(groups, ctx);
  const rows = await q(`SELECT c.id FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL${r.sql} ORDER BY c.id`, [t.workspaceId, t.projectId, ...r.args]);
  return rows.map((x) => Number(x.id));
}

test('with the flag off the filter is refused and is not in the field list', () => {
  config.crm.communityGroupFilter = false;
  assert.throws(() => adv.normalizeAdv([[{ field: 'community_group', op: 'is', value: '5' }]]), /off/);
  assert.equal(Object.hasOwn(adv.fieldsForUi(), 'community_group'), false);
  config.crm.communityGroupFilter = true;
  assert.equal(Object.hasOwn(adv.fieldsForUi(), 'community_group'), true);
});

test('the value must be a group number, and the SQL carries it as a bound parameter', () => {
  assert.throws(() => adv.normalizeAdv([[{ field: 'community_group', op: 'is', value: 'roofers' }]]), /group number/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'community_group', op: 'is', value: '1 OR 1=1' }]]), /group number/);
  const r = adv.advSql(adv.normalizeAdv([[{ field: 'community_group', op: 'is_not', value: '42' }]]), ctx);
  assert.deepEqual(r.args, [42]);
  assert.ok(r.sql.includes('NOT EXISTS') && !r.sql.includes('42'));
});

test('is and is not match an active membership in this project only', async () => {
  const a = await tenant('owner-a@example.com', 'alpha');
  await joinActive(a, a.groupId, a.memberId);
  const outsider = await tenant('owner-a2@example.com', 'bravo');
  // a second contact in project A with no membership
  const extra = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Plain Contact']);
  assert.deepEqual(await matches(a, 'is', a.groupId), [a.contactId]);
  assert.deepEqual(await matches(a, 'is_not', a.groupId), [Number(extra.insertId)]);
  // the group number of another workspace matches nothing here
  assert.deepEqual(await matches(a, 'is', outsider.groupId), []);
});

test('a membership that is revoked, and a group of another project, never count', async () => {
  const a = await tenant('owner-c@example.com', 'charlie');
  await q("INSERT INTO mem_group_members (workspace_id, project_id, group_id, member_id, status) VALUES (?,?,?,?,'revoked')", [a.workspaceId, a.projectId, a.groupId, a.memberId]);
  assert.deepEqual(await matches(a, 'is', a.groupId), []);
  // a second project in the same workspace has its own group; a membership there does not count in project one
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const g2 = await community.saveGroup({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId }, { title: 'Second club', access: 'open' });
  await q("INSERT INTO mem_group_members (workspace_id, project_id, group_id, member_id, status) VALUES (?,?,?,?,'active')", [a.workspaceId, p2.insertId, g2.id, a.memberId]);
  assert.deepEqual(await matches(a, 'is', g2.id), []);
  assert.deepEqual(await matches(a, 'is_not', g2.id), [a.contactId]);
  assert.ok(await one('SELECT 1 AS x FROM mem_members WHERE id=?', [a.memberId]));
});
