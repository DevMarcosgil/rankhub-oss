// Workflow folders and folder permissions (GHL-389). A folder is a name on a workflow (crm_workflows.folder, as before)
// that may also have a row here. A row with restricted=1 limits who can see and who can edit the workflows inside it:
// the workspace owner always can, everyone else only when listed in crm_workflow_folder_members (can_edit=1 to change
// them). No row, or restricted=0, means the folder is open to everyone who could already use workflows, so nothing
// changes for a project that never sets a permission. Calls without a person (the worker, a time trigger) are never held back.
//
// Imports only store.js, so workflows.js can call the gate without a cycle.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, quoted } from './store.js';
import { config } from '../config.js';

// GHL-388 (W4.6): sub-folders behind config.crm.workflowNestedFolders (CRM_WORKFLOW_NESTED_FOLDERS, default off). A sub-folder's
// name is its full path ("Leads / Hot"), so the workflows' folder text and every lookup above still match it, and parent_id links
// it to its parent. With the flag off, the folder rename and delete run the plain statements of main: parent_id is not read for
// them. A sub-folder left from a time with the flag on stays an ordinary folder whose name holds " / ": it keeps working by name.
export const nestingOn = () => config.crm?.workflowNestedFolders === true;
export const FOLDER_SEP = ' / ';
export const FOLDER_LEVELS = 3; // top level plus two nested levels
const FOLDER_MAX = 80;
const levelOf = (name) => String(name || '').split(FOLDER_SEP).length - 1;
const leafOf = (name) => String(name || '').split(FOLDER_SEP).pop();
// Folder names compare without case, in SQL and in the JS checks alike (MySQL matches names case-insensitively).
export const foldKey = (name) => String(name ?? '').toLowerCase();

const isOwner = (scope) => scope.role === 'owner';
const bool = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);

// Pure: given a folder row ({restricted}) and the person's member row, what may they do?
export function folderRights(folder, member, scope) {
  if (!folder || !Number(folder.restricted)) return { view: true, edit: true };
  if (scope.userId == null || isOwner(scope)) return { view: true, edit: true };
  if (!member) return { view: false, edit: false };
  return { view: true, edit: !!Number(member.can_edit) };
}

export async function rightsIn(db, scope, folderName) {
  const name = String(folderName || '');
  if (!name || scope.userId == null || isOwner(scope)) return { view: true, edit: true };
  const f = await db.get('SELECT id, restricted FROM crm_workflow_folders WHERE project_id=? AND workspace_id=? AND name=?', [scope.projectId, scope.workspaceId, name]);
  if (!f || !Number(f.restricted)) return { view: true, edit: true };
  const m = await db.get('SELECT can_edit FROM crm_workflow_folder_members WHERE folder_id=? AND user_id=? AND workspace_id=?', [f.id, scope.userId, scope.workspaceId]);
  return folderRights(f, m, scope);
}
// need: 'view' | 'edit'. Throws 403 naming the folder (for workflow moves, where the folder name is already known to the person).
export async function folderGate(db, scope, folderName, need = 'view') {
  const r = await rightsIn(db, scope, folderName);
  if (!r[need]) fail(403, `You do not have access to the folder ${quoted(folderName)}. Ask the owner.`);
  return r;
}
// Folder-tree gate: a folder the person can see is named when it refuses; one they cannot see is never named (GHL-388 review).
async function gateEdit(db, scope, folderName, { target = false } = {}) {
  const r = await rightsIn(db, scope, folderName);
  if (r.edit) return r;
  if (r.view) fail(403, `You do not have access to the folder ${quoted(folderName)}. Ask the owner.`);
  fail(403, target ? 'You do not have access to this folder. Ask the owner.' : 'A sub-folder you cannot edit is inside this folder. Ask the owner.');
}
// Folder names this person may not view, as foldKey() keys: the list hides their workflows.
export async function hiddenFolders(scope) {
  if (scope.userId == null || isOwner(scope)) return [];
  const rows = await q(`SELECT f.name FROM crm_workflow_folders f WHERE f.workspace_id=? AND f.project_id=? AND f.restricted=1
    AND NOT EXISTS (SELECT 1 FROM crm_workflow_folder_members m WHERE m.folder_id=f.id AND m.user_id=? AND m.workspace_id=f.workspace_id)`, [scope.workspaceId, scope.projectId, scope.userId]);
  return rows.map((r) => foldKey(r.name));
}

export async function listFolders(scope) {
  const folders = await q(`SELECT f.id, f.name, f.restricted, f.created_at${nestingOn() ? ', f.parent_id' : ''}, (SELECT COUNT(*) FROM crm_workflows w WHERE w.workspace_id=f.workspace_id AND w.project_id=f.project_id AND w.folder=f.name AND w.deleted_at IS NULL) AS workflows
    FROM crm_workflow_folders f WHERE f.workspace_id=? AND f.project_id=? ORDER BY f.name LIMIT 200`, [scope.workspaceId, scope.projectId]);
  const members = await q('SELECT m.folder_id, m.user_id, m.can_edit, COALESCE(u.name, u.email) AS name FROM crm_workflow_folder_members m LEFT JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? ORDER BY m.id', [scope.workspaceId, scope.projectId]);
  // The same rule as hiddenFolders, from the rows already read: a limited folder the person is not on is hidden, and so is a
  // sub-folder whose parent is hidden (its own workflows still follow its own access).
  const owner = scope.userId == null || isOwner(scope);
  const hiddenHere = (f) => !owner && Number(f.restricted) === 1 && !members.some((m) => Number(m.folder_id) === Number(f.id) && Number(m.user_id) === Number(scope.userId));
  const hiddenIds = new Set(folders.filter(hiddenHere).map((f) => Number(f.id)));
  return folders.filter((f) => !hiddenHere(f) && !(f.parent_id != null && hiddenIds.has(Number(f.parent_id)))).map((f) => ({ ...f, restricted: Number(f.restricted), workflows: Number(f.workflows), ...(nestingOn() ? { parent_id: f.parent_id == null ? null : Number(f.parent_id), level: levelOf(f.name) } : {}), members: members.filter((m) => Number(m.folder_id) === Number(f.id)).map((m) => ({ user_id: m.user_id, name: m.name, can_edit: Number(m.can_edit) })) }));
}
// GHL-388 (flag on): a folder name is trimmed and its spaces collapsed, and one name may not hold the " / " that joins
// levels, so no folder can look like, or collide with, a child of another folder. Flag off: the name is as before.
function folderLeaf(raw) {
  const name = str(raw, { max: 80, min: 1, label: 'Folder name' });
  if (!nestingOn()) return name;
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) fail(400, 'Folder name is required');
  if (clean.includes(FOLDER_SEP)) fail(400, 'A folder name cannot contain " / "');
  return clean;
}
// GHL-388: the full path of a sub-folder of `parent` called `leaf`. Refuses a fourth level, a "/" in the name and a path over 80.
function childName(parent, leaf) {
  if (levelOf(parent.name) + 1 >= FOLDER_LEVELS) fail(400, `Folders nest up to ${FOLDER_LEVELS} levels deep`);
  if (leaf.includes('/')) fail(400, 'A sub-folder name cannot contain "/"');
  const full = `${parent.name}${FOLDER_SEP}${leaf}`;
  if (full.length > FOLDER_MAX) fail(400, 'That name is too long for a sub-folder (80 characters in all)');
  return full;
}
// Every folder row of the project, read FOR UPDATE. Each tree change takes this lock first, so two changes cannot both pass
// the cycle and depth checks, and a child made during a rename reads the parent's path only after the rename commits.
async function lockTree(db, scope) {
  return db.all('SELECT id, name, parent_id, restricted FROM crm_workflow_folders WHERE workspace_id=? AND project_id=? ORDER BY id FOR UPDATE', [scope.workspaceId, scope.projectId]);
}
export async function createFolder(scope, input) {
  const leaf = folderLeaf(input.name);
  const parentRaw = nestingOn() ? String(input.parent_id ?? '').trim() : '';
  return tx(async (db) => {
    if (nestingOn()) await lockTree(db, scope);
    let name = leaf;
    let parentId = null;
    let parentRow = null;
    if (parentRaw) {
      const parent = await ownedFolder(db, scope, parentRaw);
      await gateEdit(db, scope, parent.name, { target: true });
      name = childName(parent, leaf);
      parentId = parent.id;
      parentRow = parent;
    }
    if (await db.get('SELECT id FROM crm_workflow_folders WHERE project_id=? AND workspace_id=? AND name=?', [scope.projectId, scope.workspaceId, name])) fail(409, 'A folder with that name already exists');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_workflow_folders WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 100) fail(400, 'Use up to 100 folders per project');
    const r = parentId == null
      ? await db.run('INSERT INTO crm_workflow_folders (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null])
      : await db.run('INSERT INTO crm_workflow_folders (workspace_id, project_id, name, created_by, parent_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null, parentId]);
    // A sub-folder of a limited folder starts limited to the same people (safe by default). Existing folders are not touched.
    if (parentRow && Number(parentRow.restricted)) {
      await db.run('INSERT INTO crm_workflow_folder_members (workspace_id, project_id, folder_id, user_id, can_edit) SELECT workspace_id, project_id, ?, user_id, can_edit FROM crm_workflow_folder_members WHERE folder_id=? AND workspace_id=? AND project_id=?', [r.insertId, parentRow.id, scope.workspaceId, scope.projectId]);
      await db.run('UPDATE crm_workflow_folders SET restricted=1 WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, 'workflow_folder.created', r.insertId, name);
    return parentId == null ? { id: r.insertId } : { id: r.insertId, name, parent_id: parentId };
  });
}
// Sub-folders are found by parent_id only, never by name: an older top-level folder whose name merely contains " / " is not anyone's child.
export const childrenOf = (all, id) => all.filter((g) => g.parent_id != null && Number(g.parent_id) === Number(id));
export function maxDepthBelow(all, id, depth = 0, seen = new Set()) {
  if (seen.has(Number(id))) return depth;
  seen.add(Number(id));
  let m = depth;
  for (const c of childrenOf(all, id)) m = Math.max(m, maxDepthBelow(all, c.id, depth + 1, seen));
  return m;
}
// Renames a folder and, with it, every sub-folder (walked by parent_id from the locked rows) and the workflows that name them.
async function renameTree(db, scope, f, to, all) {
  const moves = [{ id: Number(f.id), from: f.name, to }];
  const walk = (parent, seen) => {
    for (const g of childrenOf(all, parent.id)) {
      if (seen.has(Number(g.id))) continue;
      seen.add(Number(g.id));
      const leaf = g.name.startsWith(`${parent.from}${FOLDER_SEP}`) ? g.name.slice(parent.from.length + FOLDER_SEP.length) : leafOf(g.name);
      const m = { id: Number(g.id), from: g.name, to: `${parent.to}${FOLDER_SEP}${leaf}` };
      moves.push(m);
      walk({ id: m.id, from: m.from, to: m.to }, seen);
    }
  };
  walk({ id: Number(f.id), from: f.name, to }, new Set([Number(f.id)]));
  const moving = new Set(moves.map((m) => m.id));
  // Rights for every folder that changes, checked before anything is written: one refusal and nothing changes.
  for (const m of moves) await gateEdit(db, scope, m.from, { target: m.id === Number(f.id) });
  for (const m of moves) {
    if (m.to.length > FOLDER_MAX) fail(400, 'That name is too long for the folders inside it (80 characters in all)');
    if (all.some((g) => foldKey(g.name) === foldKey(m.to) && !moving.has(Number(g.id)))) fail(409, 'A folder with that name already exists');
    // A name that workflows already hold as plain text, with no folder row, would merge with them: refused.
    if (m.from !== m.to && !all.some((g) => !moving.has(Number(g.id)) && foldKey(g.name) === foldKey(m.to))
      && await db.get('SELECT id FROM crm_workflows WHERE workspace_id=? AND project_id=? AND folder=? LIMIT 1', [scope.workspaceId, scope.projectId, m.to])) {
      fail(409, 'Workflows already use that folder name, so the folder cannot take it. Pick another name.');
    }
  }
  for (const m of moves) {
    if (m.from === m.to) continue;
    await db.run('UPDATE crm_workflow_folders SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [m.to, m.id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE crm_workflows SET folder=? WHERE workspace_id=? AND project_id=? AND folder=?', [m.to, scope.workspaceId, scope.projectId, m.from]);
  }
}
async function parentOf(db, scope, f) { return f.parent_id ? ownedFolder(db, scope, f.parent_id) : null; }
async function ownedFolder(db, scope, id) {
  const f = await db.get('SELECT * FROM crm_workflow_folders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Folder'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'Folder not found');
  return f;
}
// The plain rename, as on main (flag off): one folder, its workflows by name.
async function renamePlain(db, scope, input, name) {
  const f = await ownedFolder(db, scope, input.folder_id);
  await gateEdit(db, scope, f.name, { target: true });
  if (name !== f.name && await db.get('SELECT id FROM crm_workflow_folders WHERE project_id=? AND workspace_id=? AND name=? AND id<>?', [scope.projectId, scope.workspaceId, name, f.id])) fail(409, 'A folder with that name already exists');
  await db.run('UPDATE crm_workflow_folders SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, f.id, scope.workspaceId, scope.projectId]);
  await db.run('UPDATE crm_workflows SET folder=? WHERE workspace_id=? AND project_id=? AND folder=?', [name, scope.workspaceId, scope.projectId, f.name]);
  await activity(db, scope, 'workflow_folder.renamed', f.id, `${f.name} to ${name}`);
  return { id: f.id, name };
}
export async function renameFolder(scope, input) {
  const name = folderLeaf(input.name);
  return tx(async (db) => {
    if (!nestingOn()) return renamePlain(db, scope, input, name);
    const all = await lockTree(db, scope);
    const f = await ownedFolder(db, scope, input.folder_id);
    await gateEdit(db, scope, f.name, { target: true });
    // A sub-folder is renamed by its own name; its path keeps the folder it sits in (GHL-388).
    const parent = await parentOf(db, scope, f);
    const full = parent ? childName(parent, name) : name;
    if (full !== f.name && all.some((g) => Number(g.id) !== Number(f.id) && foldKey(g.name) === foldKey(full))) fail(409, 'A folder with that name already exists');
    await renameTree(db, scope, f, full, all);
    await activity(db, scope, 'workflow_folder.renamed', f.id, `${f.name} to ${full}`);
    return { id: f.id, name: full };
  });
}
// Workflows inside move out to no folder; nothing is deleted. A limited folder that still holds workflows is not deleted: those
// workflows would become visible to everyone.
export async function deleteFolder(scope, input) {
  return tx(async (db) => {
    const all = nestingOn() ? await lockTree(db, scope) : null;
    const f = await ownedFolder(db, scope, input.folder_id);
    await gateEdit(db, scope, f.name, { target: true });
    if (all && all.some((g) => g.parent_id != null && Number(g.parent_id) === Number(f.id))) fail(409, 'Move or delete the sub-folders inside this folder first');
    if (Number(f.restricted) && await db.get('SELECT id FROM crm_workflows WHERE workspace_id=? AND project_id=? AND folder=? LIMIT 1', [scope.workspaceId, scope.projectId, f.name])) {
      fail(409, 'This folder is limited to some people and still holds workflows. Move its workflows to another folder, or open the folder to everyone, then delete it.');
    }
    const moved = await db.run("UPDATE crm_workflows SET folder='' WHERE workspace_id=? AND project_id=? AND folder=?", [scope.workspaceId, scope.projectId, f.name]);
    await db.run('DELETE FROM crm_workflow_folder_members WHERE folder_id=? AND workspace_id=? AND project_id=?', [f.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_workflow_folders WHERE id=? AND workspace_id=? AND project_id=?', [f.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'workflow_folder.deleted', f.id, `${f.name} (${moved.affectedRows} workflow(s) moved out)`);
    return { deleted: true, moved: moved.affectedRows };
  });
}
// GHL-388 (flag on only): move a folder inside another folder, or to the top (parent_id empty). Its sub-folders and the
// workflows that name them move with it. Nothing is deleted. Rights stay with each folder row.
export async function moveFolder(scope, input) {
  if (!nestingOn()) fail(404, 'Folders cannot be nested on this server');
  const raw = String(input.parent_id ?? '').trim();
  return tx(async (db) => {
    const all = await lockTree(db, scope);
    const f = await ownedFolder(db, scope, input.folder_id);
    await gateEdit(db, scope, f.name, { target: true });
    const parent = raw ? await ownedFolder(db, scope, raw) : null;
    if (!parent && !f.parent_id) return { id: f.id, name: f.name, parent_id: null, moved: false };
    if (parent) {
      // inside itself: walk up from the new parent through parent_id; meeting the folder itself is a cycle
      for (let p = parent; p; p = p.parent_id ? all.find((g) => Number(g.id) === Number(p.parent_id)) : null) {
        if (Number(p.id) === Number(f.id)) fail(400, 'A folder cannot move inside itself');
      }
      await gateEdit(db, scope, parent.name, { target: true });
    }
    // Moving to the top level needs the same rights as the folder itself (the gate above); a top-level folder carries no
    // parent check, exactly as creating one does.
    const to = parent ? childName(parent, f.parent_id ? leafOf(f.name) : f.name) : (f.parent_id ? leafOf(f.name) : f.name);
    const below = maxDepthBelow(all, f.id);
    const newLevel = parent ? levelOf(parent.name) + 1 : 0;
    if (newLevel + below > FOLDER_LEVELS - 1) fail(400, `Folders nest up to ${FOLDER_LEVELS} levels deep`);
    const parentId = parent ? parent.id : null;
    if (to === f.name && parentId === (f.parent_id ?? null)) return { id: f.id, name: f.name, parent_id: parentId, moved: false };
    await renameTree(db, scope, f, to, all);
    await db.run('UPDATE crm_workflow_folders SET parent_id=? WHERE id=? AND workspace_id=? AND project_id=?', [parentId, f.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'workflow_folder.moved', f.id, `${f.name} to ${to}`);
    return { id: f.id, name: to, parent_id: parentId, moved: true };
  });
}
// members: [{ user_id, can_edit }]. The person setting it is kept as an editor so they cannot lock themselves out.
export async function setFolderAccess(scope, input) {
  const restricted = bool(input.restricted) ? 1 : 0;
  let members = input.members ?? [];
  if (typeof members === 'string') { try { members = JSON.parse(members || '[]'); } catch { fail(400, 'members must be a list'); } }
  if (!Array.isArray(members) || members.length > 100) fail(400, 'members must be a list of up to 100 people');
  return tx(async (db) => {
    const f = await ownedFolder(db, scope, input.folder_id);
    await gateEdit(db, scope, f.name, { target: true });
    const clean = new Map();
    for (const m of members) {
      const uid = Number(m?.user_id);
      if (!Number.isSafeInteger(uid) || uid < 1) fail(400, 'Each person needs a user id');
      if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, scope.workspaceId])) fail(404, 'That person is not in this workspace');
      clean.set(uid, bool(m.can_edit) ? 1 : 0);
    }
    if (restricted && scope.userId != null && !clean.has(scope.userId) && !isOwner(scope)) clean.set(scope.userId, 1);
    await db.run('DELETE FROM crm_workflow_folder_members WHERE folder_id=? AND workspace_id=? AND project_id=?', [f.id, scope.workspaceId, scope.projectId]);
    for (const [uid, edit] of clean) await db.run('INSERT INTO crm_workflow_folder_members (workspace_id, project_id, folder_id, user_id, can_edit) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, f.id, uid, edit]);
    await db.run('UPDATE crm_workflow_folders SET restricted=? WHERE id=? AND workspace_id=? AND project_id=?', [restricted, f.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'workflow_folder.access', f.id, `${f.name}: ${restricted ? `limited to ${clean.size} person(s)` : 'open to everyone'}`);
    return { id: f.id, restricted, members: clean.size };
  });
}
// A workflow moved into a folder that has a row but no one has typed before: the name alone is fine (implicit folder).
export const folderExists = async (scope, name) => !!(await one('SELECT id FROM crm_workflow_folders WHERE project_id=? AND workspace_id=? AND name=?', [scope.projectId, scope.workspaceId, name]));
