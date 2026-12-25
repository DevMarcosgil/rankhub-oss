// test/crm.workflow-w46.folders.db.test.js - GHL parity W4.6, row GHL-388 (sub-folders) against the test database (CI).
// Flag off: no sub-folder controls on the page, a parent id is ignored, and the folder list has no parent key. Flag on: a
// sub-folder is a full path ("Leads / Hot"); renaming or moving a folder moves its sub-folders and the workflows that name
// them, and deletes none. Refusals: a fourth level, "/" in a name, a path over 80, a folder moved inside itself, a delete
// that would orphan sub-folders. Every read and write is also tried from another workspace, another project of the same
// workspace, a viewer (HTTP), and a folder the person may only view. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const folders = await import('../src/crm/workflow-folders.js');
const wf = await import('../src/crm/workflows.js');
const { foldKey } = folders;

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowNestedFolders = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowNestedFolders = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const workflow = async (name, folder, p2 = projectId, ws = workspaceId) => (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, trigger_type) VALUES (?,?,?,?,'draft','{}','manual')", [ws, p2, name, folder])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, workflow, b, page: (extra = '') => b.get(`/crm/workflows?project=${projectId}${extra}`) };
}
const names = async (projectId) => (await q('SELECT name FROM crm_workflow_folders WHERE project_id=? ORDER BY name', [projectId])).map((r) => r.name);
const folderOf = async (wid) => (await one('SELECT folder FROM crm_workflows WHERE id=?', [wid])).folder;
const countWf = async (projectId) => Number((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE project_id=? AND deleted_at IS NULL', [projectId])).n);
async function rejects(fn, status) {
  try { await fn(); } catch (e) { assert.equal(e.statusCode, status, e.message); return e.message; }
  assert.fail(`expected a ${status}`);
}

test('GHL-388 flag off: the page has no sub-folder controls, a parent id is ignored and the list has no parent key', async () => {
  const a = await tenant('w46-flag-off@example.com');
  const made = await folders.createFolder(a.scope, { name: 'Leads', parent_id: '999' });
  assert.deepEqual(made, { id: made.id }); // the parent id is ignored: a top-level folder, nothing more in the answer
  const listed = await folders.listFolders(a.scope);
  assert.equal(listed.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(listed[0], 'parent_id'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(listed[0], 'level'), false);
  const r = await a.page('&tab=admin');
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /move-folder|Inside folder|name="parent_id"/);
  await rejects(() => folders.moveFolder(a.scope, { folder_id: made.id, parent_id: '' }), 404);
});

test('GHL-388 nesting: a sub-folder is a full path; rename and move carry its sub-folders and workflows, and delete none', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-nest@example.com');
  const leads = (await folders.createFolder(a.scope, { name: 'Leads' })).id;
  const hot = await folders.createFolder(a.scope, { name: 'Hot', parent_id: leads });
  assert.equal(hot.name, 'Leads / Hot');
  const warm = await folders.createFolder(a.scope, { name: 'Warm', parent_id: hot.id });
  assert.equal(warm.name, 'Leads / Hot / Warm');
  const w1 = await a.workflow('Hot nurture', 'Leads / Hot');
  const w2 = await a.workflow('Warm nurture', 'Leads / Hot / Warm');
  const before = await countWf(a.projectId);

  // rename the top folder by its own name: both sub-folder paths and their workflows follow it
  const renamed = await folders.renameFolder(a.scope, { folder_id: leads, name: 'Sales' });
  assert.equal(renamed.name, 'Sales');
  assert.deepEqual(await names(a.projectId), ['Sales', 'Sales / Hot', 'Sales / Hot / Warm']);
  assert.equal(await folderOf(w1), 'Sales / Hot');
  assert.equal(await folderOf(w2), 'Sales / Hot / Warm');
  // a sub-folder is renamed by its leaf name only
  await folders.renameFolder(a.scope, { folder_id: hot.id, name: 'Cold' });
  assert.equal(await folderOf(w1), 'Sales / Cold');
  assert.equal(await folderOf(w2), 'Sales / Cold / Warm');

  // move the sub-folder to the top: its path loses the parent, its own sub-folder follows, nothing is deleted
  const moved = await folders.moveFolder(a.scope, { folder_id: hot.id, parent_id: '' });
  assert.equal(moved.moved, true);
  assert.equal(moved.name, 'Cold');
  assert.equal(await folderOf(w1), 'Cold');
  assert.equal(await folderOf(w2), 'Cold / Warm');
  // and back under the top folder
  await folders.moveFolder(a.scope, { folder_id: hot.id, parent_id: leads });
  assert.equal(await folderOf(w2), 'Sales / Cold / Warm');
  assert.equal(await countWf(a.projectId), before, 'no workflow is deleted by a rename or a move');
  const listed = await folders.listFolders(a.scope);
  assert.equal(listed.find((f) => f.name === 'Sales / Cold / Warm').level, 2);
  assert.equal(listed.find((f) => f.name === 'Sales / Cold / Warm').parent_id, hot.id);
  assert.equal(warm.name, 'Leads / Hot / Warm'); // the answer of the create call is the path as it was then
});

test('GHL-388 nesting: refusals for depth, a slash, length, a collision, a folder moved into itself and a delete that would orphan sub-folders', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-refuse@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Top' })).id;
  const mid = (await folders.createFolder(a.scope, { name: 'Mid', parent_id: top })).id;
  const deep = (await folders.createFolder(a.scope, { name: 'Deep', parent_id: mid })).id;
  await rejects(() => folders.createFolder(a.scope, { name: 'Too deep', parent_id: deep }), 400);
  await rejects(() => folders.createFolder(a.scope, { name: 'a/b', parent_id: top }), 400);
  await rejects(() => folders.createFolder(a.scope, { name: 'x'.repeat(80), parent_id: top }), 400);
  await rejects(() => folders.createFolder(a.scope, { name: 'Mid', parent_id: top }), 409);
  await rejects(() => folders.moveFolder(a.scope, { folder_id: top, parent_id: deep }), 400); // inside its own sub-folder
  await rejects(() => folders.moveFolder(a.scope, { folder_id: mid, parent_id: mid }), 400);
  await rejects(() => folders.deleteFolder(a.scope, { folder_id: mid }), 409); // Deep would be orphaned
  assert.deepEqual(await names(a.projectId), ['Top', 'Top / Mid', 'Top / Mid / Deep']);
  // Mid (with Deep under it) cannot move under a level-1 folder: that would be a fourth level
  const other = (await folders.createFolder(a.scope, { name: 'Other' })).id;
  const inner = (await folders.createFolder(a.scope, { name: 'Inner', parent_id: other })).id;
  await rejects(() => folders.moveFolder(a.scope, { folder_id: mid, parent_id: inner }), 400);
  assert.equal(await one('SELECT name FROM crm_workflow_folders WHERE id=?', [mid]).then((r) => r.name), 'Top / Mid');
  // a leaf can be deleted; its workflows move out of it, none are deleted
  const w = await a.workflow('Deep flow', 'Top / Mid / Deep');
  const del = await folders.deleteFolder(a.scope, { folder_id: deep });
  assert.equal(del.moved, 1);
  assert.equal(await folderOf(w), '');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE id=? AND deleted_at IS NULL', [w])).n, 1);
  // a top folder with a name clash at the top level is refused by its leaf too
  await rejects(() => folders.createFolder(a.scope, { name: 'Top' }), 409);
});

test('GHL-388 nesting: another workspace, another project and a read-only limit are refused; a viewer cannot change folders', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-iso-a@example.com');
  const other = await tenant('w46-iso-b@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Top' })).id;
  const sub = (await folders.createFolder(a.scope, { name: 'Sub', parent_id: top })).id;
  // another workspace
  await rejects(() => folders.renameFolder(other.scope, { folder_id: top, name: 'Hacked' }), 404);
  await rejects(() => folders.moveFolder(other.scope, { folder_id: sub, parent_id: '' }), 404);
  await rejects(() => folders.createFolder(other.scope, { name: 'Child', parent_id: top }), 404);
  // another project of the same workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const sameWsOtherProject = { ...a.scope, projectId: p2 };
  await rejects(() => folders.renameFolder(sameWsOtherProject, { folder_id: top, name: 'Hacked' }), 404);
  await rejects(() => folders.moveFolder(sameWsOtherProject, { folder_id: sub, parent_id: '' }), 404);
  await rejects(() => folders.deleteFolder(sameWsOtherProject, { folder_id: sub }), 404);
  assert.deepEqual(await names(a.projectId), ['Top', 'Top / Sub'], 'nothing changed by the refused calls');
  // a viewer cannot make or move a folder through the page (owner or admin only in the app)
  const v = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-viewer@example.com', 'x', 'Viewer', 'viewer']);
  const vb = createBrowser(app, { cookie: `rh_session=${session(v.insertId, a.workspaceId)}` });
  const post = (payload) => vb.request({ method: 'POST', url: `/crm/workflows?project=${a.projectId}`, payload });
  const r1 = await post({ action: 'move-folder', folder_id: String(sub), parent_id: '' });
  assert.ok(r1.statusCode >= 400, `viewer move-folder must be refused, got ${r1.statusCode}`);
  const r2 = await post({ action: 'create-folder', name: 'Viewer made this', parent_id: String(top) });
  assert.ok(r2.statusCode >= 400, `viewer create-folder must be refused, got ${r2.statusCode}`);
  assert.deepEqual(await names(a.projectId), ['Top', 'Top / Sub']);
});

test('GHL-388 nesting: a sub-folder under a limited folder needs edit rights on the folder above', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-limit@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Limited' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [top]);
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-member@example.com', 'x', 'Member', 'member']);
  await q('INSERT INTO crm_workflow_folder_members (workspace_id, project_id, folder_id, user_id, can_edit) VALUES (?,?,?,?,0)', [a.workspaceId, a.projectId, top, m.insertId]);
  const viewer = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  await rejects(() => folders.createFolder(viewer, { name: 'Nope', parent_id: top }), 403);
  assert.deepEqual(await names(a.projectId), ['Limited'], 'the refused sub-folder was not made');
  // with edit rights the same call is allowed
  await q('UPDATE crm_workflow_folder_members SET can_edit=1 WHERE folder_id=? AND user_id=?', [top, m.insertId]);
  const made = await folders.createFolder(viewer, { name: 'Yes', parent_id: top });
  assert.equal(made.name, 'Limited / Yes');
});

test('GHL-388 security: a sub-folder the person cannot edit blocks the rename and move of its parent; nothing is written', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-sec-restricted@example.com');
  const P = (await folders.createFolder(a.scope, { name: 'Parent' })).id;
  const Q = (await folders.createFolder(a.scope, { name: 'Other top' })).id;
  const R = (await folders.createFolder(a.scope, { name: 'Child', parent_id: P })).id;
  const wf1 = await a.workflow('In child', 'Parent / Child');
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [R]);
  // the person may edit P (open) but is not a member of the restricted child R
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-sec-m@example.com', 'x', 'Editor', 'member']);
  const person = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  const snapshot = async () => JSON.stringify([await names(a.projectId), await folderOf(wf1), await q('SELECT id, parent_id FROM crm_workflow_folders WHERE project_id=? ORDER BY id', [a.projectId])]);
  const before = await snapshot();
  await rejects(() => folders.renameFolder(person, { folder_id: P, name: 'Renamed' }), 403);
  await rejects(() => folders.moveFolder(person, { folder_id: P, parent_id: Q }), 403);
  assert.equal(await snapshot(), before, 'the refused rename and move wrote nothing');
  // the restricted child itself is refused too
  await rejects(() => folders.renameFolder(person, { folder_id: R, name: 'Nope' }), 403);
});

test('GHL-388 security: a folder name holding " / " is refused on create and on rename, top level and child; spaces are collapsed first', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-sec-names@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Top' })).id;
  const child = (await folders.createFolder(a.scope, { name: 'Kid', parent_id: top })).id;
  for (const bad of ['A / B', '  A   /   B  ', 'A\t/\tB', 'x /  y']) {
    await rejects(() => folders.createFolder(a.scope, { name: bad }), 400);
    await rejects(() => folders.createFolder(a.scope, { name: bad, parent_id: top }), 400);
    await rejects(() => folders.renameFolder(a.scope, { folder_id: top, name: bad }), 400);
    await rejects(() => folders.renameFolder(a.scope, { folder_id: child, name: bad }), 400);
  }
  assert.deepEqual(await names(a.projectId), ['Top', 'Top / Kid']);
  // spaces are collapsed and trimmed before the save
  const ok = await folders.createFolder(a.scope, { name: '  Spaced   out  ' });
  assert.deepEqual(await names(a.projectId), ['Spaced out', 'Top', 'Top / Kid']);
  assert.ok(ok.id);
});

test('GHL-388 security: a rename that would make a full name an existing folder name is refused and writes nothing', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-sec-collide@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Sales' })).id;
  const cold = (await folders.createFolder(a.scope, { name: 'Cold', parent_id: top })).id;
  // an older top-level folder literally named "Sales / Hot" (no parent): the child may not take that path
  await q("INSERT INTO crm_workflow_folders (workspace_id, project_id, name, restricted) VALUES (?,?,'Sales / Hot',0)", [a.workspaceId, a.projectId]);
  await rejects(() => folders.renameFolder(a.scope, { folder_id: cold, name: 'Hot' }), 409);
  assert.deepEqual(await names(a.projectId), ['Sales', 'Sales / Cold', 'Sales / Hot']);
});

const Z_id = (_names, a) => one('SELECT id FROM crm_workflow_folders WHERE project_id=? AND name=?', [a.projectId, 'Z']).then((r) => r.id);

test('GHL-388 security: an older top-level folder named "A / B" is not touched when its namesake "A" is renamed or moved', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-sec-legacy@example.com');
  const A = (await folders.createFolder(a.scope, { name: 'A' })).id;
  await q("INSERT INTO crm_workflow_folders (workspace_id, project_id, name, restricted) VALUES (?,?,'A / B',0)", [a.workspaceId, a.projectId]);
  const legacyWf = await a.workflow('Legacy', 'A / B');
  await folders.renameFolder(a.scope, { folder_id: A, name: 'Z' });
  assert.equal(await folderOf(legacyWf), 'A / B');
  assert.deepEqual(await names(a.projectId), ['A / B', 'Z']);
  const Y = (await folders.createFolder(a.scope, { name: 'Y' })).id;
  await folders.moveFolder(a.scope, { folder_id: await Z_id(null, a), parent_id: Y });
  assert.equal(await folderOf(legacyWf), 'A / B');
  assert.deepEqual(await names(a.projectId), ['A / B', 'Y', 'Y / Z']);
});

test('GHL-388 security: folders in another project and another workspace are untouched by a rename or move', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-sec-iso@example.com');
  const other = await tenant('w46-sec-iso-b@example.com');
  const P = (await folders.createFolder(a.scope, { name: 'Shared name' })).id;
  const C = (await folders.createFolder(a.scope, { name: 'Kid', parent_id: P })).id;
  const oP = (await folders.createFolder(other.scope, { name: 'Shared name' })).id;
  const oC = (await folders.createFolder(other.scope, { name: 'Kid', parent_id: oP })).id;
  const oWf = await other.workflow('Theirs', 'Shared name / Kid');
  await folders.renameFolder(a.scope, { folder_id: P, name: 'Moved' });
  assert.deepEqual(await names(other.projectId), ['Shared name', 'Shared name / Kid']);
  assert.equal(await folderOf(oWf), 'Shared name / Kid');
  assert.equal((await one('SELECT parent_id FROM crm_workflow_folders WHERE id=?', [oC])).parent_id, oP);
  // a second project of the same workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const sameWs = { ...a.scope, projectId: p2 };
  await rejects(() => folders.renameFolder(sameWs, { folder_id: C, name: 'Hijack' }), 404);
  await rejects(() => folders.moveFolder(sameWs, { folder_id: P, parent_id: '' }), 404);
  assert.deepEqual(await names(a.projectId), ['Moved', 'Moved / Kid']);
  assert.equal(await folderOf(oWf), 'Shared name / Kid', 'the other workspace workflow is still where it was');
});

// ---- review fixes (PR #459 round 2) ----
const member = async (a, email, name = 'Member') => {
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, email, 'x', name, 'member']);
  return { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member', id: m.insertId };
};
const memberRow = (a, folderId, who, canEdit) => q('INSERT INTO crm_workflow_folder_members (workspace_id, project_id, folder_id, user_id, can_edit) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, folderId, who.userId, canEdit ? 1 : 0]);
const msgOf = async (fn, status) => { try { await fn(); } catch (e) { assert.equal(e.statusCode, status, e.message); return e.message; } assert.fail(`expected a ${status}`); };

test('GHL-388 race: A into B and B into A at the same moment, two connections: exactly one succeeds and no cycle is left', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-race@example.com');
  const A = (await folders.createFolder(a.scope, { name: 'Race A' })).id;
  const B = (await folders.createFolder(a.scope, { name: 'Race B' })).id;
  const results = await Promise.allSettled([
    folders.moveFolder(a.scope, { folder_id: A, parent_id: B }),
    folders.moveFolder(a.scope, { folder_id: B, parent_id: A }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const bad = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => r.reason?.message || r.status)));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].reason.statusCode, 400);
  const rows = await q('SELECT id, parent_id FROM crm_workflow_folders WHERE project_id=?', [a.projectId]);
  const parentOfId = new Map(rows.map((r) => [Number(r.id), r.parent_id == null ? null : Number(r.parent_id)]));
  for (const r of rows) {
    const seen = new Set();
    for (let p = Number(r.id); p != null; p = parentOfId.get(p)) { assert.equal(seen.has(p), false, 'cycle'); seen.add(p); }
  }
  assert.equal(rows.filter((r) => r.parent_id != null).length, 1);
});

test('GHL-388 flag off: rename and delete behave as on main (plain names, workflows follow, a delete moves its workflows out)', async () => {
  const a = await tenant('w46-flagoff-ops@example.com');
  const k = (await folders.createFolder(a.scope, { name: 'Keep' })).id;
  const w1 = await a.workflow('Kept flow', 'Keep');
  assert.deepEqual(await folders.renameFolder(a.scope, { folder_id: k, name: 'Kept' }), { id: k, name: 'Kept' });
  assert.equal(await folderOf(w1), 'Kept');
  const g = (await folders.createFolder(a.scope, { name: 'Gone' })).id;
  const w2 = await a.workflow('Going flow', 'Gone');
  assert.deepEqual(await folders.deleteFolder(a.scope, { folder_id: g }), { deleted: true, moved: 1 });
  assert.equal(await folderOf(w2), '');
  assert.deepEqual(await names(a.projectId), ['Kept']);
  assert.equal(await countWf(a.projectId), 2, 'no workflow was deleted');
});

test('GHL-388 flag off after use: a nested folder keeps working as a plain folder whose name holds " / "; rename and delete still allowed, nothing unreachable', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-after-use@example.com');
  const P = (await folders.createFolder(a.scope, { name: 'Parent' })).id;
  await folders.createFolder(a.scope, { name: 'Kid', parent_id: P });
  const w = await a.workflow('Kid flow', 'Parent / Kid');
  config.crm.workflowNestedFolders = false;
  const listed = await folders.listFolders(a.scope);
  assert.deepEqual(listed.map((f) => f.name).sort(), ['Parent', 'Parent / Kid']);
  assert.equal(Object.prototype.hasOwnProperty.call(listed[0], 'parent_id'), false);
  await folders.renameFolder(a.scope, { folder_id: P, name: 'Renamed' });
  assert.deepEqual(await names(a.projectId), ['Parent / Kid', 'Renamed']);
  assert.equal(await folderOf(w), 'Parent / Kid');
  await folders.deleteFolder(a.scope, { folder_id: (await one('SELECT id FROM crm_workflow_folders WHERE project_id=? AND name=?', [a.projectId, 'Renamed'])).id });
  assert.deepEqual(await names(a.projectId), ['Parent / Kid']);
  assert.equal(await folderOf(w), 'Parent / Kid');
  const kid = (await one('SELECT id FROM crm_workflow_folders WHERE project_id=? AND name=?', [a.projectId, 'Parent / Kid'])).id;
  assert.deepEqual(await folders.deleteFolder(a.scope, { folder_id: kid }), { deleted: true, moved: 1 });
  assert.equal(await folderOf(w), '');
});

test('GHL-388 review: a refused sub-folder names only folders the person can see', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-leak@example.com');
  const top = (await folders.createFolder(a.scope, { name: 'Open top' })).id;
  const hid = (await folders.createFolder(a.scope, { name: 'Secret sub', parent_id: top })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [hid]);
  const who = await member(a, 'w46-leak-m@example.com');
  const msg = await msgOf(() => folders.renameFolder(who, { folder_id: top, name: 'Renamed' }), 403);
  assert.equal(msg.includes('Secret sub'), false, msg);
  assert.match(msg, /A sub-folder you cannot edit is inside this folder/);
  const other = (await folders.createFolder(a.scope, { name: 'Other top' })).id;
  const msg2 = await msgOf(() => folders.moveFolder(who, { folder_id: top, parent_id: other }), 403);
  assert.equal(msg2.includes('Secret sub'), false, msg2);
  assert.deepEqual(await names(a.projectId), ['Open top', 'Open top / Secret sub', 'Other top']);
});

test('GHL-388 review: a child created under a limited parent starts limited to the same people; an existing child is not changed', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-copy@example.com');
  const P = (await folders.createFolder(a.scope, { name: 'Limited parent' })).id;
  const before = (await folders.createFolder(a.scope, { name: 'Old kid', parent_id: P })).id;
  const M = await member(a, 'w46-copy-m@example.com', 'Listed');
  const N = await member(a, 'w46-copy-n@example.com', 'Not listed');
  await memberRow(a, P, M, false);
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [P]);
  const newKid = (await folders.createFolder(a.scope, { name: 'New kid', parent_id: P })).id;
  assert.equal(Number((await one('SELECT restricted FROM crm_workflow_folders WHERE id=?', [newKid])).restricted), 1);
  assert.equal(Number((await one('SELECT restricted FROM crm_workflow_folders WHERE id=?', [before])).restricted), 0, 'an existing child keeps its access');
  assert.deepEqual((await folders.listFolders(M)).map((f) => f.name).sort(), ['Limited parent', 'Limited parent / New kid', 'Limited parent / Old kid']);
  assert.deepEqual(await folders.listFolders(N), [], 'a sub-folder whose parent the person cannot open is hidden too');
  assert.equal((await folders.hiddenFolders(N)).includes(foldKey('Limited parent / New kid')), true);
});

test('GHL-388 review: a limited folder that still holds workflows is not deleted; it can be after they move out', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-vault@example.com');
  const V = (await folders.createFolder(a.scope, { name: 'Vault' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [V]);
  const w = await a.workflow('Vault flow', 'Vault');
  const msg = await msgOf(() => folders.deleteFolder(a.scope, { folder_id: V }), 409);
  assert.match(msg, /still holds workflows/);
  assert.match(msg, /Move its workflows to another folder, or open the folder to everyone/);
  assert.deepEqual(await names(a.projectId), ['Vault']);
  assert.equal(await folderOf(w), 'Vault');
  await q("UPDATE crm_workflows SET folder='Other' WHERE id=?", [w]);
  assert.deepEqual(await folders.deleteFolder(a.scope, { folder_id: V }), { deleted: true, moved: 0 });
});

test('GHL-388 review: a rename onto a name that workflows already hold as plain text (no folder row) is refused with 409', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-implicit@example.com');
  const pick = (await folders.createFolder(a.scope, { name: 'Pick' })).id;
  const loose = await a.workflow('Loose flow', 'Loose');
  await msgOf(() => folders.renameFolder(a.scope, { folder_id: pick, name: 'Loose' }), 409);
  assert.deepEqual(await names(a.projectId), ['Pick']);
  assert.equal(await folderOf(loose), 'Loose');
});

test('GHL-388 review: folder names match without case in the hidden check, the list and the workflow list', async () => {
  config.crm.workflowNestedFolders = true;
  const a = await tenant('w46-case@example.com');
  const S = (await folders.createFolder(a.scope, { name: 'Secret' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [S]);
  const w = await a.workflow('Lowercase copy', 'secret');
  const who = await member(a, 'w46-case-m@example.com');
  assert.equal((await folders.hiddenFolders(who)).includes('secret'), true);
  assert.deepEqual((await folders.listFolders(who)).map((f) => f.name), []);
  const wfList = await wf.listWorkflows(who);
  assert.equal(wfList.some((x) => Number(x.id) === w), false, 'a case-different folder name does not slip past');
});
