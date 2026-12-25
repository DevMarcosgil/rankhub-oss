// The email library, W2.2: nested folders for templates, campaigns and sequences (D-A2-117), HTML import (D-A2-116) and template sharing
// (D-A2-118). Owner/admin only (the tool checks the role). Everything is scoped by workspace_id and project_id.
//   - Folders are per project and per kind. A folder can hold folders (up to four deep). Deleting a folder moves what is in it up one level.
//   - Import takes pasted HTML or a published page on a web address. The HTML is cleaned by the email builder's own sanitizer (scripts,
//     styles, forms, event handlers and unsafe links are dropped) and becomes ONE editable "HTML" block, never rendered raw. A web address is
//     fetched through the network guard (https only, no private addresses, no redirects, 10 seconds, 300 KB).
//   - Share: a link anyone signed in to RankHub can open to add a COPY of the template to their own project. 14 days, 25 uses, revocable.
//     Push: owner/admin copies a template into other projects of the same workspace. Every copy is re-checked by the builder on the way in.
import crypto from 'node:crypto';
import dns from 'node:dns';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { guardedLookup, guardedConnect } from '../engines/broken-links-guard.js';
import { sanitizeHtml, readBlocks, IMPORTED_HTML_MAX } from './email-builder.js';
import {
  FOLDER_KINDS, MAX_FOLDER_DEPTH, MAX_FOLDERS_PER_KIND, cleanFolderName, folderPath, canMoveFolder, folderTree,
  IMPORT_MAX_BYTES, IMPORT_SOURCES, titleOf, bodyOf, cleanImportUrl, SHARE_DAYS, SHARE_TOKEN_RE,
} from './email-rules-w22.js';

const ITEM_TABLE = { template: 'crm_email_templates', campaign: 'crm_campaigns', sequence: 'crm_sequences' };
const kindOf = (v) => (FOLDER_KINDS.includes(String(v)) ? String(v) : fail(400, 'The folder type is template, campaign or sequence'));
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

// ---------- folders ----------
async function allFolders(reader, scope, kind) {
  const sql = 'SELECT id, parent_id, name FROM crm_email_folders WHERE workspace_id=? AND project_id=? AND kind=? ORDER BY name, id LIMIT 500';
  const args = [scope.workspaceId, scope.projectId, kind];
  return reader.all ? reader.all(sql, args) : q(sql, args);
}
export async function listFolders(scope, input = {}) {
  const kind = kindOf(input.kind || 'template');
  const rows = (await allFolders({ all: null }, scope, kind)).map((r) => ({ id: Number(r.id), parent_id: r.parent_id == null ? null : Number(r.parent_id), name: r.name }));
  const counts = await q(`SELECT folder_id, COUNT(*) AS n FROM ${ITEM_TABLE[kind]} WHERE workspace_id=? AND project_id=? AND folder_id IS NOT NULL GROUP BY folder_id`, [scope.workspaceId, scope.projectId]);
  const n = new Map(counts.map((c) => [Number(c.folder_id), Number(c.n)]));
  const current = input.folder_id ? Number(input.folder_id) : null;
  const path = current ? folderPath(rows, current) : [];
  if (current && !path) fail(404, 'Folder not found');
  return { kind, tree: folderTree(rows).map((f) => ({ ...f, items: n.get(f.id) || 0 })), path: path || [], current, children: rows.filter((r) => r.parent_id === current).map((r) => ({ ...r, items: n.get(r.id) || 0 })) };
}
export async function saveFolder(scope, input) {
  const kind = kindOf(input.kind);
  const nm = cleanFolderName(input.name);
  if (nm.error) fail(400, nm.error);
  return tx(async (db) => {
    const rows = await allFolders(db, scope, kind);
    const parent = input.parent_id === undefined || input.parent_id === null || input.parent_id === '' ? null : idOf(input.parent_id, 'Folder');
    if (parent != null) {
      const path = folderPath(rows, parent);
      if (!path) fail(404, 'Folder not found');
      if (path.length >= MAX_FOLDER_DEPTH) fail(400, `Folders go up to ${MAX_FOLDER_DEPTH} levels deep`);
    }
    const editing = rows.find((r) => Number(r.id) === Number(input.folder_id || 0));
    const where = editing && input.parent_id === undefined ? (editing.parent_id == null ? null : Number(editing.parent_id)) : parent; // a rename alone stays in its own folder
    const sibling = rows.find((r) => String(r.name).toLowerCase() === nm.value.toLowerCase() && (r.parent_id == null ? null : Number(r.parent_id)) === where && Number(r.id) !== Number(input.folder_id || 0));
    if (sibling) fail(409, 'A folder with that name is already here');
    if (input.folder_id) { // rename and/or move
      const id = idOf(input.folder_id, 'Folder');
      const cur = rows.find((r) => Number(r.id) === id);
      if (!cur) fail(404, 'Folder not found');
      const target = input.parent_id === undefined ? (cur.parent_id == null ? null : Number(cur.parent_id)) : parent;
      if (!canMoveFolder(rows, id, target)) fail(400, 'A folder cannot go inside itself or exceed the depth limit');
      await db.run('UPDATE crm_email_folders SET name=?, parent_id=? WHERE id=? AND workspace_id=? AND project_id=?', [nm.value, target, id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'email_folder.updated', id, nm.value);
      return { id };
    }
    if (rows.length >= MAX_FOLDERS_PER_KIND) fail(400, `Use up to ${MAX_FOLDERS_PER_KIND} folders`);
    const r = await db.run('INSERT INTO crm_email_folders (workspace_id, project_id, kind, parent_id, name, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, kind, parent, nm.value, scope.userId ?? null]);
    await activity(db, scope, 'email_folder.created', r.insertId, nm.value);
    return { id: Number(r.insertId) };
  });
}
export async function deleteFolder(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  return tx(async (db) => {
    const f = await db.get('SELECT id, kind, parent_id, name FROM crm_email_folders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
    if (!f) fail(404, 'Folder not found');
    // What is inside moves up one level, so deleting a folder never loses a template, campaign, sequence or sub-folder.
    await db.run('UPDATE crm_email_folders SET parent_id=? WHERE parent_id=? AND workspace_id=? AND project_id=?', [f.parent_id, f.id, scope.workspaceId, scope.projectId]);
    await db.run(`UPDATE ${ITEM_TABLE[f.kind]} SET folder_id=? WHERE folder_id=? AND workspace_id=? AND project_id=?`, [f.parent_id, f.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_email_folders WHERE id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    await activity(db, scope, 'email_folder.deleted', f.id, f.name);
    return { deleted: true, id: Number(f.id) };
  });
}
// folder_id empty = back to the top level.
export async function moveItem(scope, input) {
  const kind = kindOf(input.kind);
  const itemId = idOf(input.item_id, 'Item');
  return tx(async (db) => {
    let folder = null;
    if (input.folder_id !== undefined && input.folder_id !== null && input.folder_id !== '') {
      const f = await db.get('SELECT id FROM crm_email_folders WHERE id=? AND workspace_id=? AND project_id=? AND kind=?', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId, kind]);
      if (!f) fail(404, 'Folder not found');
      folder = Number(f.id);
    }
    const r = await db.run(`UPDATE ${ITEM_TABLE[kind]} SET folder_id=? WHERE id=? AND workspace_id=? AND project_id=?`, [folder, itemId, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Item not found');
    return { id: itemId, folder_id: folder };
  });
}
// The items of one kind in one folder (folder '' = top level, 'all' = everything), for the library page.
export async function listItems(scope, input = {}) {
  const kind = kindOf(input.kind || 'template');
  const f = String(input.folder_id ?? '');
  const where = f === 'all' ? '' : /^\d{1,12}$/.test(f) ? ' AND folder_id=?' : ' AND folder_id IS NULL';
  const cols = kind === 'template' ? 'id, name, subject, category' : kind === 'campaign' ? 'id, name, subject, channel, status' : 'id, name, status';
  return q(`SELECT ${cols}, folder_id FROM ${ITEM_TABLE[kind]} WHERE workspace_id=? AND project_id=?${where} ORDER BY name, id LIMIT 300`, [scope.workspaceId, scope.projectId, ...(where.includes('?') ? [Number(f)] : [])]);
}

// ---------- HTML import ----------
let agent = null;
let fetchImpl = null;
export function setImportFetch(fn) { fetchImpl = fn || null; }
function dispatcher() {
  if (!agent) agent = new Agent({ connect: guardedConnect(buildConnector({ timeout: 8000, lookup: guardedLookup({ allowLoopback: false, lookup: dns.lookup }) }), { allowLoopback: false }), headersTimeout: 8000, bodyTimeout: 8000, maxRedirections: 0 });
  return agent;
}
// The page behind a web address, as text. Refuses anything that is not a small https HTML page on a public host.
export async function fetchPage(rawUrl) {
  const c = cleanImportUrl(rawUrl);
  if (c.error) fail(400, c.error);
  if (fetchImpl) { const r = await fetchImpl(c.value); return String(r.text ?? '').slice(0, IMPORT_MAX_BYTES); }
  try {
    const res = await undiciFetch(c.value, { dispatcher: dispatcher(), redirect: 'error', signal: AbortSignal.timeout(10000), headers: { accept: 'text/html', 'user-agent': 'RankHub-template-import' } });
    if (!res.ok) fail(502, `That address answered ${res.status}`);
    if (!/text\/html|application\/xhtml/i.test(res.headers.get('content-type') || '')) fail(400, 'That address is not a web page (HTML)');
    if (Number(res.headers.get('content-length') || 0) > IMPORT_MAX_BYTES) fail(400, 'That page is too large to import (300 KB)');
    const chunks = []; let n = 0;
    for await (const ch of res.body ?? []) { n += ch.length; if (n > IMPORT_MAX_BYTES) { res.body.cancel?.().catch(() => {}); fail(400, 'That page is too large to import (300 KB)'); } chunks.push(ch); }
    return Buffer.concat(chunks).toString('utf8');
  } catch (e) {
    if (e.crm) throw e;
    fail(502, 'That address could not be reached, or it points to a private or internal network');
  }
}
// input: { source, html | url, name?, subject?, category?, folder_id? }. Creates a template holding one cleaned HTML block.
export async function importHtml(scope, input) {
  const source = IMPORT_SOURCES[input.source] ? String(input.source) : (input.url ? 'url' : 'html');
  let html = input.url && !input.html ? await fetchPage(input.url) : String(input.html ?? '');
  if (!html.trim()) fail(400, 'Paste the HTML of the email, or give the address of a published copy');
  if (Buffer.byteLength(html) > IMPORT_MAX_BYTES) fail(400, 'That HTML is too large to import (300 KB)');
  const clean = sanitizeHtml(bodyOf(html), { maxLength: IMPORTED_HTML_MAX }).trim();
  if (!clean || !textLike(clean)) fail(400, 'Nothing usable was left after cleaning that HTML');
  if (clean.length > IMPORTED_HTML_MAX - 5000) fail(400, 'This email is too large to import even after cleaning. Remove unused markup or large inline pictures and try again.');
  const title = titleOf(html);
  const name = str(input.name || title || `Imported email (${IMPORT_SOURCES[source]})`, { max: 120, min: 1, label: 'Template name' });
  const subject = str(input.subject ?? title, { max: 200, label: 'Subject' });
  const category = String(input.category || '');
  const blocks = JSON.stringify([{ type: 'html', html: clean, imported: true }]);
  return tx(async (db) => {
    let folder = null;
    if (input.folder_id) {
      const f = await db.get("SELECT id FROM crm_email_folders WHERE id=? AND workspace_id=? AND project_id=? AND kind='template'", [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
      if (!f) fail(404, 'Folder not found');
      folder = Number(f.id);
    }
    const r = await db.run("INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks, folder_id, created_by) VALUES (?,?,?,?,?,'marketing',?,?,?)", [scope.workspaceId, scope.projectId, name, subject, category.slice(0, 40), blocks, folder, scope.userId ?? null]);
    await activity(db, scope, 'email_template.imported', r.insertId, `${IMPORT_SOURCES[source]}: ${name}`);
    return { id: Number(r.insertId), name, characters: clean.length };
  });
}
const textLike = (html) => html.replace(/<[^>]+>/g, '').trim().length > 0 || /<img\b/i.test(html);

// ---------- sharing ----------
const appUrl = () => String(config.appUrl || '').replace(/\/+$/, '');
export async function createShare(scope, input) {
  const t = await one('SELECT id, name FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_template_shares WHERE template_id=? AND workspace_id=? AND revoked_at IS NULL AND expires_at>?', [t.id, scope.workspaceId, toMysql(new Date())])).n);
  if (n >= 5) fail(400, 'This template already has 5 active share links. Revoke one first.');
  const token = crypto.randomBytes(16).toString('hex');
  const expires = new Date(Date.now() + SHARE_DAYS * 86400000);
  await q('INSERT INTO crm_template_shares (workspace_id, project_id, template_id, token, expires_at, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.id, token, toMysql(expires), scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email_template.shared',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, t.id, t.name]);
  return { token, url: `${appUrl()}/crm/email-template-share/${token}`, expires_at: expires.toISOString(), days: SHARE_DAYS };
}
export async function listShares(scope, input = {}) {
  const rows = await q(`SELECT s.id, s.template_id, t.name AS template_name, s.expires_at, s.revoked_at, s.uses, s.created_at, s.token FROM crm_template_shares s
    JOIN crm_email_templates t ON t.id=s.template_id AND t.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.project_id=?${input.template_id ? ' AND s.template_id=?' : ''} ORDER BY s.id DESC LIMIT 100`,
  [scope.workspaceId, scope.projectId, ...(input.template_id ? [idOf(input.template_id, 'Template')] : [])]);
  return rows.map((r) => ({ id: Number(r.id), template_id: Number(r.template_id), template_name: r.template_name, expires_at: r.expires_at, revoked: !!r.revoked_at, uses: Number(r.uses), url: `${appUrl()}/crm/email-template-share/${r.token}` }));
}
export async function revokeShare(scope, input) {
  const r = await q('UPDATE crm_template_shares SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [idOf(input.share_id, 'Share link'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Share link not found');
  return { revoked: true };
}
// The template behind a link, for a signed-in person to look at before copying. Reveals the name and subject only.
export async function shareInfo(token) {
  if (!SHARE_TOKEN_RE.test(String(token || ''))) return null;
  const s = await one('SELECT s.id, s.uses, t.name, t.subject FROM crm_template_shares s JOIN crm_email_templates t ON t.id=s.template_id AND t.workspace_id=s.workspace_id WHERE s.token=? AND s.workspace_id>0 AND s.revoked_at IS NULL AND s.expires_at>? AND s.uses<25', [token, toMysql(new Date())]);
  return s ? { name: s.name, subject: s.subject } : null;
}
// Copies a template into `target` ({ workspaceId, projectId }). The blocks are read through the builder, so only valid, cleaned blocks arrive.
async function copyTemplate(db, source, target, userId, label) {
  const blocks = readBlocks(source.blocks);
  if (!blocks.length) fail(409, 'That template has nothing in it to copy');
  const r = await db.run('INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [target.workspaceId, target.projectId, `${label}${source.name}`.slice(0, 120), source.subject, source.category || '', source.content_style || 'marketing', JSON.stringify(blocks), userId ?? null]);
  return Number(r.insertId);
}
export async function acceptShare(scope, input) {
  const token = String(input.token ?? '').trim().split('/').pop();
  if (!SHARE_TOKEN_RE.test(token)) fail(400, 'That is not a template share link');
  return tx(async (db) => {
    const s = await db.get('SELECT * FROM crm_template_shares WHERE token=? AND workspace_id>0 AND revoked_at IS NULL AND expires_at>? AND uses<25 FOR UPDATE', [token, toMysql(new Date())]);
    if (!s) fail(404, 'This share link has expired or was withdrawn');
    const t = await db.get('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=?', [s.template_id, s.workspace_id]);
    if (!t) fail(404, 'This share link has expired or was withdrawn');
    const id = await copyTemplate(db, t, scope, scope.userId, 'Shared: ');
    await db.run('UPDATE crm_template_shares SET uses=uses+1 WHERE id=? AND workspace_id=?', [s.id, s.workspace_id]);
    await activity(db, scope, 'email_template.received', id, t.name);
    return { id, name: `Shared: ${t.name}`.slice(0, 120) };
  });
}
// Owner/admin pushes a template to other projects of THIS workspace. project_ids = the projects to copy it into.
export async function pushTemplate(scope, input) {
  const t = await one('SELECT * FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  const ids = [...new Set((Array.isArray(input.project_ids) ? input.project_ids : String(input.project_ids ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0 && n !== scope.projectId))].slice(0, 20);
  if (!ids.length) fail(400, 'Choose at least one other project');
  const out = [];
  await tx(async (db) => {
    const projects = await db.all(`SELECT id FROM projects WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
    if (projects.length !== ids.length) fail(404, 'A project was not found');
    for (const p of projects) {
      const id = await copyTemplate(db, t, { workspaceId: scope.workspaceId, projectId: Number(p.id) }, scope.userId, '');
      out.push({ project_id: Number(p.id), template_id: id });
    }
    await activity(db, scope, 'email_template.pushed', t.id, `${t.name} to ${ids.length} project(s)`);
  });
  return { copied: out };
}
