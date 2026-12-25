// Social Planner library (GHL parity W7.4): hashtag groups (D-A5-009) and post templates (D-A5-029).
// Storage only. Nothing here publishes, schedules or sends: a template or a hashtag group only fills the composer when a
// person asks, and what they then save goes through compose() (src/social/planner.js) and the publish gate as before.
// Off unless SOCIAL_LIBRARY_ENABLED=1 (config.social.libraryEnabled). Every query is scoped by workspace_id and project_id.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import { CHANNEL_KEYS, channelList } from './planner.js';

export const MAX_TAGS = 30; // hashtags in one group
export const MAX_GROUPS = 50; // hashtag groups per project
export const MAX_TEMPLATES = 100; // post templates per project
export const MAX_TAGS_CHARS = 1000; // the tags column is VARCHAR(1000) (migration 386)
const MAX_CHANNELS_CHARS = 255; // the channels column is VARCHAR(255) (migration 387)
const TAG_RE = /^[\p{L}\p{N}_]{1,50}$/u;

export function enabled() {
  return config.social?.libraryEnabled === true;
}

function requireEnabled() {
  if (!enabled()) fail(404, 'The post library is not turned on for this install.');
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

/** "#a, b  #c" -> ['a', 'b', 'c'] (leading # removed, case-insensitive duplicates dropped). Throws 400 on a bad tag. */
export function parseTags(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/);
  const out = [];
  for (const piece of raw) {
    const t = String(piece).trim().replace(/^#+/, '');
    if (!t) continue;
    if (!TAG_RE.test(t)) fail(400, `"${clean(t, 50)}" is not a hashtag. Use letters, numbers and underscores only.`);
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  if (!out.length) fail(400, 'Add at least one hashtag.');
  if (out.length > MAX_TAGS) fail(400, `A group holds at most ${MAX_TAGS} hashtags.`);
  return out;
}

function cleanName(v) {
  const n = clean(v, 80);
  if (!n) fail(400, 'Give the group a name.');
  return n;
}

// ---------- hashtag groups ----------

export async function listHashtagGroups(scope) {
  if (!enabled()) return [];
  return q('SELECT id, name, tags, updated_at FROM social_hashtag_groups WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT ?', [scope.workspaceId, scope.projectId, MAX_GROUPS]);
}

export async function readHashtagGroup(scope, id) {
  return one('SELECT id, name, tags FROM social_hashtag_groups WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
}

/** Create (no id) or rename / retag (id). Returns { id }. */
export async function saveHashtagGroup(scope, { id, name, tags } = {}) {
  requireEnabled();
  const n = cleanName(name);
  const list = parseTags(tags).map((t) => `#${t}`).join(' '); // stored ready to paste: "#realestate #lexington"
  if (list.length > MAX_TAGS_CHARS) fail(400, `The hashtags together are ${list.length} characters; a group holds at most ${MAX_TAGS_CHARS}. Use fewer or shorter tags.`);
  try {
    if (id) {
      const r = await q('UPDATE social_hashtag_groups SET name=?, tags=?, updated_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [n, list, Number(id), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Hashtag group not found');
      return { id: Number(id) };
    }
    const count = Number((await one('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (count >= MAX_GROUPS) fail(409, `This project already has ${MAX_GROUPS} hashtag groups. Delete one first.`);
    const r = await q('INSERT INTO social_hashtag_groups (workspace_id, project_id, name, tags, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, n, list, scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, `A hashtag group named ${n} already exists.`);
    throw e;
  }
}

/** Second step of a delete: the caller must pass confirm === 'yes' (the page asks first). */
export async function deleteHashtagGroup(scope, id, { confirm } = {}) {
  requireEnabled();
  if (confirm !== 'yes') fail(400, 'Confirm the delete first.');
  const r = await q('DELETE FROM social_hashtag_groups WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Hashtag group not found');
  return { id: Number(id) };
}

// ---------- post templates ----------

export async function listTemplates(scope) {
  if (!enabled()) return [];
  return q('SELECT id, name, body, title, link, channels, updated_at FROM social_post_templates WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT ?', [scope.workspaceId, scope.projectId, MAX_TEMPLATES]);
}

export async function readTemplate(scope, id) {
  return one('SELECT id, name, body, title, link, channels FROM social_post_templates WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
}

/**
 * Save a post as a template. Only the words, title, link and networks are kept: no picture, no time, no queue, nothing
 * about approval, so a template can never carry a schedule into a new post.
 */
export async function saveTemplate(scope, { id, name, text, title, link, channels } = {}) {
  requireEnabled();
  const n = cleanName(name);
  const body = clean(text, 5000);
  if (!body) fail(400, 'Write the post text before saving it as a template.');
  const lk = clean(link, 1000);
  if (lk && !/^https:\/\/[^\s]+$/.test(lk)) fail(400, 'The link must start with https://');
  const chs = channelList(channels);
  const unknown = chs.filter((c) => !CHANNEL_KEYS.includes(c));
  if (unknown.length) fail(400, `Unknown network: ${clean(unknown[0], 20)}`);
  if (chs.join(',').length > MAX_CHANNELS_CHARS) fail(400, 'Too many networks for one template.');
  const vals = [n, body, clean(title, 120) || null, lk || null, chs.join(',') || null];
  try {
    if (id) {
      const r = await q('UPDATE social_post_templates SET name=?, body=?, title=?, link=?, channels=?, updated_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [...vals, Number(id), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Template not found');
      return { id: Number(id) };
    }
    const count = Number((await one('SELECT COUNT(*) AS n FROM social_post_templates WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (count >= MAX_TEMPLATES) fail(409, `This project already has ${MAX_TEMPLATES} templates. Delete one first.`);
    const r = await q('INSERT INTO social_post_templates (workspace_id, project_id, name, body, title, link, channels, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...vals, scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, `A template named ${n} already exists.`);
    throw e;
  }
}

export async function deleteTemplate(scope, id, { confirm } = {}) {
  requireEnabled();
  if (confirm !== 'yes') fail(400, 'Confirm the delete first.');
  const r = await q('DELETE FROM social_post_templates WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Template not found');
  return { id: Number(id) };
}

/** LIKE pattern for a text search, with % _ and \ escaped. Empty input -> null (no filter). */
export function searchPattern(term) {
  const t = clean(term, 80);
  return t ? `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
}

// ---------- saved post searches (D-A5-018) ----------
// A saved view is a name and the words of a calendar search. It only re-runs the search; it never creates, schedules or
// changes a post. Off unless SOCIAL_LIBRARY_ENABLED=1 AND CRM_SOCIAL_SAVED_VIEWS=1 (config.crm.socialSavedViews).

export const MAX_VIEWS = 30; // saved searches per project

function requireViews() {
  requireEnabled();
  if (config.crm?.socialSavedViews !== true) fail(404, 'Saved searches are not turned on for this install.');
}

export async function listViews(scope) {
  if (!enabled() || config.crm?.socialSavedViews !== true) return [];
  return q('SELECT id, name, query FROM social_saved_views WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT ?', [scope.workspaceId, scope.projectId, MAX_VIEWS]);
}

export async function saveView(scope, { name, query } = {}) {
  requireViews();
  const n = cleanName(name);
  const words = clean(query, 80);
  if (!words) fail(400, 'Type the words to search for before saving the search.');
  const count = Number((await one('SELECT COUNT(*) AS n FROM social_saved_views WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (count >= MAX_VIEWS) fail(409, `This project already has ${MAX_VIEWS} saved searches. Delete one first.`);
  try {
    const r = await q('INSERT INTO social_saved_views (workspace_id, project_id, name, query, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, n, words, scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, `A saved search named ${n} already exists.`);
    throw e;
  }
}

/** Second step of a delete: the caller must pass confirm === 'yes'. */
export async function deleteView(scope, id, { confirm } = {}) {
  requireViews();
  if (confirm !== 'yes') fail(400, 'Confirm the delete first.');
  const r = await q('DELETE FROM social_saved_views WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Saved search not found');
  return { id: Number(id) };
}

export async function readView(scope, id) {
  return one('SELECT id, name, query FROM social_saved_views WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
}
