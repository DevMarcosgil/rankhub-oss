// Live Edit + Annotate — the store (migration 941).
//
// Overrides: one row per (workspace, scope, page, selector) with an
// append-only version history. Every write passes through the sanitizer
// in ./css.js — the store never holds unsanitized CSS, and the render
// path sanitizes AGAIN on the way out (defense in depth: a row written
// by any future path is still inert when served).
//
// Annotations: the Annotate mode's work items (draft → sent → in_progress
// → done), workspace-scoped with an optional project. Agents reach them
// through the harness/live-edit tool; the panel reaches them through the
// owner-session API. CSS is never writable through either agent surface.
import { q, one } from '../db.js';
import { sanitizeSelector, sanitizeDeclarations, composeRule } from './css.js';

const fail = (code, message) => Object.assign(new Error(message), { code });

export const OVERRIDE_SCOPES = ['page', 'site', 'selector'];
export const ANNOTATION_STATES = ['draft', 'sent', 'in_progress', 'done'];
export const ANNOTATION_TRANSITIONS = {
  draft: ['sent', 'done'],
  sent: ['in_progress', 'done'],
  in_progress: ['done'],
  done: [],
};

export function normalizePagePath(raw) {
  let p = typeof raw === 'string' ? raw : '';
  p = p.split('?')[0].split('#')[0].trim();
  if (!p) p = '/';
  if (!p.startsWith('/')) p = '/' + p;
  if (p.length > 500) throw fail('invalid_args', 'Live Edit page path is too long (500 characters max).');
  return p;
}

// ---------- overrides ----------

const overrideOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), scope: r.scope,
  page_path: r.page_path || '', selector: r.selector, css_text: r.css_text,
  current_version: Number(r.current_version), active: Number(r.active) === 1,
  created_by_user_id: r.created_by_user_id ?? null, updated_by_user_id: r.updated_by_user_id ?? null,
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

export async function saveOverride(workspaceId, { scope = 'page', pagePath = '', selector, cssText, userId = null } = {}) {
  if (!OVERRIDE_SCOPES.includes(scope)) throw fail('invalid_args', `Live Edit scope must be one of: ${OVERRIDE_SCOPES.join(', ')}.`);
  const cleanSelector = sanitizeSelector(selector);
  const cleanCss = sanitizeDeclarations(cssText);
  const path = scope === 'page' ? normalizePagePath(pagePath) : '';
  const existing = await one(
    'SELECT * FROM live_edit_overrides WHERE workspace_id = ? AND scope = ? AND page_path = ? AND selector = ?',
    [workspaceId, scope, path, cleanSelector],
  );
  if (existing) {
    const version = Number(existing.current_version) + 1;
    await q('UPDATE live_edit_overrides SET css_text = ?, current_version = ?, active = 1, updated_by_user_id = ? WHERE id = ? AND workspace_id = ?',
      [cleanCss, version, userId, existing.id, workspaceId]);
    await q('INSERT INTO live_edit_override_versions (override_id, workspace_id, version, css_text, note, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?)',
      [existing.id, workspaceId, version, cleanCss, 'save', userId]);
    bustCssCache(workspaceId);
    return overrideOut(await one('SELECT * FROM live_edit_overrides WHERE id = ? AND workspace_id = ?', [existing.id, workspaceId]));
  }
  const ins = await q(
    'INSERT INTO live_edit_overrides (workspace_id, scope, page_path, selector, css_text, current_version, active, created_by_user_id, updated_by_user_id) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)',
    [workspaceId, scope, path, cleanSelector, cleanCss, userId, userId],
  );
  const id = Number(ins.insertId);
  await q('INSERT INTO live_edit_override_versions (override_id, workspace_id, version, css_text, note, created_by_user_id) VALUES (?, ?, 1, ?, ?, ?)',
    [id, workspaceId, cleanCss, 'save', userId]);
  bustCssCache(workspaceId);
  return overrideOut(await one('SELECT * FROM live_edit_overrides WHERE id = ? AND workspace_id = ?', [id, workspaceId]));
}

export async function listOverrides(workspaceId, { pagePath = null } = {}) {
  const rows = pagePath
    ? await q('SELECT * FROM live_edit_overrides WHERE workspace_id = ? AND (scope <> \'page\' OR page_path = ?) ORDER BY scope, selector', [workspaceId, normalizePagePath(pagePath)])
    : await q('SELECT * FROM live_edit_overrides WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200', [workspaceId]);
  const out = [];
  for (const r of rows) {
    const versions = await q('SELECT version, css_text, note, created_by_user_id, created_at FROM live_edit_override_versions WHERE override_id = ? AND workspace_id = ? ORDER BY version', [r.id, workspaceId]);
    out.push({ ...overrideOut(r), versions: versions.map((v) => ({ version: Number(v.version), css_text: v.css_text, note: v.note || null, created_by_user_id: v.created_by_user_id ?? null, created_at: v.created_at })) });
  }
  return out;
}

export async function rollbackOverride(workspaceId, id, toVersion, userId = null) {
  const row = await one('SELECT * FROM live_edit_overrides WHERE workspace_id = ? AND id = ?', [workspaceId, Number(id) || 0]);
  if (!row) throw fail('not_found', `No Live Edit override #${id} in this workspace.`);
  const snap = await one('SELECT * FROM live_edit_override_versions WHERE override_id = ? AND workspace_id = ? AND version = ?', [row.id, workspaceId, Number(toVersion) || 0]);
  if (!snap) throw fail('not_found', `Override #${id} has no version ${toVersion} to roll back to.`);
  const version = Number(row.current_version) + 1;
  await q('UPDATE live_edit_overrides SET css_text = ?, current_version = ?, active = 1, updated_by_user_id = ? WHERE id = ? AND workspace_id = ?',
    [snap.css_text, version, userId, row.id, workspaceId]);
  await q('INSERT INTO live_edit_override_versions (override_id, workspace_id, version, css_text, note, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?)',
    [row.id, workspaceId, version, snap.css_text, `rollback to v${Number(toVersion)}`, userId]);
  bustCssCache(workspaceId);
  return overrideOut(await one('SELECT * FROM live_edit_overrides WHERE id = ? AND workspace_id = ?', [row.id, workspaceId]));
}

export async function deactivateOverride(workspaceId, id, userId = null) {
  const row = await one('SELECT * FROM live_edit_overrides WHERE workspace_id = ? AND id = ?', [workspaceId, Number(id) || 0]);
  if (!row) throw fail('not_found', `No Live Edit override #${id} in this workspace.`);
  await q('UPDATE live_edit_overrides SET active = 0, updated_by_user_id = ? WHERE id = ? AND workspace_id = ?', [userId, row.id, workspaceId]);
  bustCssCache(workspaceId);
  return overrideOut(await one('SELECT * FROM live_edit_overrides WHERE id = ? AND workspace_id = ?', [row.id, workspaceId]));
}

// The render path: the exact CSS served for (workspace, page). Sanitized
// again here — a row that somehow holds unsanitized text is skipped, never
// served. Cached briefly per process; writes bust the workspace's entries.
const cssCache = new Map();
const CSS_CACHE_MS = 15000;
export function bustCssCache(workspaceId) {
  for (const k of [...cssCache.keys()]) if (k.startsWith(`${workspaceId}|`)) cssCache.delete(k);
}
export async function cssForPage(workspaceId, pagePath) {
  const path = normalizePagePath(pagePath);
  const key = `${workspaceId}|${path}`;
  const hit = cssCache.get(key);
  if (hit && Date.now() - hit.at < CSS_CACHE_MS) return hit.css;
  const rows = await q(
    "SELECT selector, css_text FROM live_edit_overrides WHERE workspace_id = ? AND active = 1 AND (scope IN ('site', 'selector') OR (scope = 'page' AND page_path = ?)) ORDER BY scope, id",
    [workspaceId, path],
  );
  const rules = [];
  for (const r of rows) {
    try { rules.push(composeRule(r.selector, r.css_text)); } catch { /* unsanitized row: skip, never serve */ }
  }
  const css = rules.join('\n');
  cssCache.set(key, { at: Date.now(), css });
  return css;
}

// Public pages carry no session: the workspace is the one whose project
// owns the host's domain (the same domain → project mapping the fleet
// sites render by). The platform's own app domain is ambiguous by
// definition and resolves to nothing.
const hostCache = new Map();
export async function workspaceIdForHost(host, appHost = '') {
  const h = String(host || '').split(':')[0].trim().toLowerCase().replace(/^www\./, '');
  if (!h || h === String(appHost || '').toLowerCase().replace(/^www\./, '')) return null;
  const hit = hostCache.get(h);
  if (hit && Date.now() - hit.at < 60000) return hit.ws;
  // This lookup is pre-scope by definition — it RESOLVES the workspace from
  // the host; the workspace_id predicate states the invariant that only a
  // workspace-owned project domain can resolve (the column is NOT NULL).
  const row = await one('SELECT workspace_id FROM projects WHERE workspace_id IS NOT NULL AND (LOWER(domain) = ? OR LOWER(domain) = ?) LIMIT 1', [h, `www.${h}`]).catch(() => null);
  const ws = row ? Number(row.workspace_id) : null;
  hostCache.set(h, { at: Date.now(), ws });
  return ws;
}

// ---------- annotations ----------

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

const annotationOut = (r, { withScreenshot = false } = {}) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id),
  project_id: r.project_id == null ? null : Number(r.project_id),
  page_path: r.page_path || '', selector: r.selector || null,
  note: r.note, marks: parseJson(r.marks_json) || [],
  has_screenshot: !!r.screenshot,
  ...(withScreenshot ? { screenshot: r.screenshot || null } : {}),
  status: r.status, resolution_note: r.resolution_note || null,
  created_by_user_id: r.created_by_user_id ?? null,
  resolved_by_user_id: r.resolved_by_user_id ?? null,
  resolved_by_api_key_id: r.resolved_by_api_key_id == null ? null : Number(r.resolved_by_api_key_id),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

function normalizeMarks(marks) {
  if (marks == null) return [];
  if (typeof marks === 'string') { try { marks = JSON.parse(marks); } catch { marks = null; } }
  if (!Array.isArray(marks)) throw fail('invalid_args', 'Annotation marks must be an array of {type, x, y, w, h} shapes.');
  return marks.slice(0, 50).map((m) => {
    if (!m || typeof m !== 'object') throw fail('invalid_args', 'Annotation marks must be objects.');
    const type = ['circle', 'box', 'arrow'].includes(m.type) ? m.type : 'box';
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(-0.1, Math.min(1.1, n)) : 0; };
    return { type, x: num(m.x), y: num(m.y), w: num(m.w), h: num(m.h), ...(m.x2 != null ? { x2: num(m.x2), y2: num(m.y2) } : {}) };
  });
}

function normalizeScreenshot(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw fail('invalid_args', 'Annotation screenshot must be a data URL string.');
  if (value.length > 900000) throw fail('invalid_args', 'Annotation screenshot is too large (900 KB max after compression).');
  if (!/^data:image\/(jpeg|png);base64,[a-z0-9+/=]+$/i.test(value)) throw fail('invalid_args', 'Annotation screenshot must be a JPEG or PNG data URL.');
  return value;
}

export async function createAnnotation(workspaceId, { projectId = null, pagePath = '', selector = null, note, marks = [], screenshot = null, status = 'draft', userId = null } = {}) {
  const text = typeof note === 'string' ? note.trim() : '';
  if (!text) throw fail('invalid_args', 'An annotation needs the owner\'s words — what should change?');
  if (text.length > 5000) throw fail('invalid_args', 'Annotation note is too long (5000 characters max).');
  if (!ANNOTATION_STATES.includes(status) || status === 'done' || status === 'in_progress') {
    throw fail('invalid_args', 'A new annotation starts as draft or sent.');
  }
  let project = null;
  if (projectId != null && Number(projectId) > 0) {
    const p = await one('SELECT id FROM projects WHERE workspace_id = ? AND id = ?', [workspaceId, Number(projectId)]);
    if (!p) throw fail('not_found', `No project #${projectId} in this workspace.`);
    project = Number(projectId);
  }
  const cleanSelector = selector ? sanitizeSelector(selector) : null;
  const ins = await q(
    'INSERT INTO live_edit_annotations (workspace_id, project_id, page_path, selector, note, marks_json, screenshot, status, created_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [workspaceId, project, normalizePagePath(pagePath), cleanSelector, text.slice(0, 5000), JSON.stringify(normalizeMarks(marks)), normalizeScreenshot(screenshot), status, userId],
  );
  return annotationOut(await one('SELECT * FROM live_edit_annotations WHERE id = ? AND workspace_id = ?', [Number(ins.insertId), workspaceId]));
}

export async function listAnnotations(workspaceId, { projectId = undefined, status = null, limit = 100 } = {}) {
  const where = ['workspace_id = ?'];
  const args = [workspaceId];
  if (projectId !== undefined && projectId !== null) { where.push('(project_id = ? OR project_id IS NULL)'); args.push(Number(projectId)); }
  if (status) {
    if (!ANNOTATION_STATES.includes(status)) throw fail('invalid_args', `Annotation status must be one of: ${ANNOTATION_STATES.join(', ')}.`);
    where.push('status = ?'); args.push(status);
  }
  const rows = await q(`SELECT * FROM live_edit_annotations WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, [...args, Math.max(1, Math.min(200, Number(limit) || 100))]);
  return rows.map((r) => annotationOut(r));
}

export async function getAnnotation(workspaceId, id) {
  const row = await one('SELECT * FROM live_edit_annotations WHERE workspace_id = ? AND id = ?', [workspaceId, Number(id) || 0]);
  return annotationOut(row, { withScreenshot: true });
}

export async function setAnnotationStatus(workspaceId, id, { status, resolutionNote = null, actor = {} } = {}) {
  const row = await one('SELECT * FROM live_edit_annotations WHERE workspace_id = ? AND id = ?', [workspaceId, Number(id) || 0]);
  if (!row) throw fail('not_found', `No Live Edit annotation #${id} in this workspace.`);
  if (!ANNOTATION_STATES.includes(status)) throw fail('invalid_args', `Annotation status must be one of: ${ANNOTATION_STATES.join(', ')}.`);
  const allowed = ANNOTATION_TRANSITIONS[row.status] || [];
  if (status !== row.status && !allowed.includes(status)) {
    throw fail('invalid_transition', `Annotation #${id} is ${row.status}; it cannot move to ${status}. Allowed: ${allowed.join(', ') || 'none — it is closed'}.`);
  }
  const done = status === 'done';
  await q('UPDATE live_edit_annotations SET status = ?, resolution_note = ?, resolved_by_user_id = ?, resolved_by_api_key_id = ? WHERE id = ? AND workspace_id = ?',
    [status, resolutionNote != null ? String(resolutionNote).slice(0, 5000) : row.resolution_note,
     done ? (actor.user_id ?? null) : row.resolved_by_user_id,
     done ? (actor.api_key_id ?? null) : row.resolved_by_api_key_id, row.id, workspaceId]);
  return annotationOut(await one('SELECT * FROM live_edit_annotations WHERE id = ? AND workspace_id = ?', [row.id, workspaceId]));
}
