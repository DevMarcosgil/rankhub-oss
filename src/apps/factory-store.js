// App Factory work records (Phase 6.1, 2026-12-24): the Idea to Launch
// app's OWN store, read and written by the apps/factory catalog tool.
//
// The artifact app (Space slug app-factory-fleet-tester-assembly-line) keeps
// its records in a SQLite file (app.db) via drizzle. This module opens THE
// SAME file with node's built-in SQLite and speaks the app's own table and
// record shapes — there is no second store and no sync: a row written here
// is the row the app renders, and vice versa. Shapes, orderings, defaults
// and validation limits mirror server/src/actions.ts + schema.ts of the
// Space exactly (ideas: pipeline order sort/id; specs: newest first;
// items: board order sort/id; addItem sort = last same-kind sibling + 1).
//
// The path comes from FACTORY_DB_PATH (ops points it at the app's file).
// A missing path or a missing file is a hard error — this module NEVER
// creates the file, so a misconfigured host fails loudly instead of
// silently forking the work records into an empty second store.
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// node:sqlite is loaded lazily on first use: on a host whose Node lacks it,
// the tool answers an honest factory_store_unavailable instead of failing
// the whole tool registry at import time.
let DatabaseSyncImpl = null;
let sqliteLoadError = null;
function loadSqlite() {
  if (DatabaseSyncImpl || sqliteLoadError) return;
  try { ({ DatabaseSync: DatabaseSyncImpl } = require('node:sqlite')); }
  catch (e) { sqliteLoadError = e; }
}

export const ITEM_KINDS = ['station', 'role', 'asset', 'research', 'phase', 'decision', 'engine_phase'];
export const IDEA_STAGES = ['explore', 'research', 'build', 'launch', 'shipped', 'parked'];

export function factoryDbPath() {
  return process.env.FACTORY_DB_PATH || null;
}

function open(readOnly = false) {
  loadSqlite();
  if (!DatabaseSyncImpl) {
    throw Object.assign(new Error(`factory_store_unavailable: node:sqlite could not be loaded on this host (${sqliteLoadError?.message || 'unknown error'}).`), { code: 'factory_store_unavailable' });
  }
  const file = factoryDbPath();
  if (!file) {
    throw Object.assign(new Error('The factory work-record store is not configured on this host (FACTORY_DB_PATH is unset).'), { code: 'factory_store_not_configured' });
  }
  if (!fs.existsSync(file)) {
    throw Object.assign(new Error(`factory_store_not_found: ${file} does not exist — refusing to create a second store.`), { code: 'factory_store_not_found' });
  }
  const db = new DatabaseSyncImpl(file, { readOnly });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function withDb(fn, readOnly = false) {
  const db = open(readOnly);
  try { return fn(db); } finally { db.close(); }
}

const iso = (ms) => new Date(Number(ms)).toISOString();
const ideaOut = (r) => ({ id: Number(r.id), title: r.title, pitch: r.pitch, stage: r.stage, notes: r.notes, campaign_id: r.campaign_id == null ? null : Number(r.campaign_id), created_at: iso(r.created_at) });
const specOut = (r) => ({ id: Number(r.id), title: r.title, content: r.content, idea_id: r.idea_id == null ? null : Number(r.idea_id), created_at: iso(r.created_at) });
const itemOut = (r) => ({ id: Number(r.id), kind: r.kind, title: r.title, body: r.body, status: r.status, sort: Number(r.sort), meta: r.meta, created_at: iso(r.created_at) });

export function invalid(message) {
  throw Object.assign(new Error(`invalid_args: ${message}`), { code: 'invalid_args' });
}
export function reqStr(value, { label, trim = false, min = 0, max, fallback } = {}) {
  if (value == null) {
    if (fallback !== undefined) return fallback;
    invalid(`${label} is required`);
  }
  let s = String(value);
  if (trim) s = s.trim();
  if (s.length < min) invalid(`${label} must be at least ${min} character${min === 1 ? '' : 's'}`);
  if (max != null && s.length > max) invalid(`${label} must be at most ${max} characters`);
  return s;
}
export function optId(value, label) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) invalid(`${label} must be a positive integer`);
  return n;
}

// ------------------------------------------------------------------ ideas
export function listIdeas() {
  return withDb((db) => db.prepare('SELECT * FROM ideas ORDER BY sort ASC, id ASC').all().map(ideaOut), true);
}

export function getIdea(id) {
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  return withDb((db) => {
    const row = db.prepare('SELECT * FROM ideas WHERE id = ?').get(n);
    return row ? ideaOut(row) : null;
  }, true);
}

// Factory × GTM merge (Dec 24, 2026): the launch write-back. When an
// idea is launched, its campaign — the launch stage of this same
// lineage, a gtm_campaigns row in the main store — is recorded on the
// idea row (campaign_id has been in the app's schema from the start)
// and the idea's stage advances to 'launch'. These are the only two
// idea writes the merge adds; the artifact app reads the same columns.
export function setIdeaCampaign(id, campaignId) {
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const cid = optId(campaignId, 'campaign_id');
  if (cid == null) invalid('campaign_id is required');
  return withDb((db) => {
    const existing = db.prepare('SELECT * FROM ideas WHERE id = ?').get(n);
    if (!existing) return null;
    db.prepare('UPDATE ideas SET campaign_id = ? WHERE id = ?').run(cid, n);
    return ideaOut(db.prepare('SELECT * FROM ideas WHERE id = ?').get(n));
  });
}

export function setIdeaStage(id, stage) {
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  if (!IDEA_STAGES.includes(stage)) invalid(`stage must be one of ${IDEA_STAGES.join(', ')}`);
  return withDb((db) => {
    const existing = db.prepare('SELECT * FROM ideas WHERE id = ?').get(n);
    if (!existing) return null;
    db.prepare('UPDATE ideas SET stage = ? WHERE id = ?').run(stage, n);
    return ideaOut(db.prepare('SELECT * FROM ideas WHERE id = ?').get(n));
  });
}

// ------------------------------------------------------------------ specs
export function listSpecs() {
  return withDb((db) => db.prepare('SELECT * FROM specs ORDER BY id DESC').all().map(specOut), true);
}

export function createSpec({ title, content, idea_id = null } = {}) {
  const t = reqStr(title, { label: 'title', trim: true, min: 1, max: 120 });
  const c = reqStr(content, { label: 'content', min: 1, max: 8000 });
  const ideaId = optId(idea_id, 'idea_id');
  return withDb((db) => {
    const info = db.prepare('INSERT INTO specs (title, content, idea_id, created_at) VALUES (?,?,?,?)')
      .run(t, c, ideaId, Date.now());
    return specOut(db.prepare('SELECT * FROM specs WHERE id = ?').get(Number(info.lastInsertRowid)));
  });
}

export function updateSpec(id, patch = {}) {
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const sets = [];
  const vals = [];
  if (patch.title !== undefined) { sets.push('title = ?'); vals.push(reqStr(patch.title, { label: 'title', trim: true, min: 1, max: 120 })); }
  if (patch.content !== undefined) { sets.push('content = ?'); vals.push(reqStr(patch.content, { label: 'content', min: 1, max: 8000 })); }
  if (patch.idea_id !== undefined) { sets.push('idea_id = ?'); vals.push(optId(patch.idea_id, 'idea_id')); }
  return withDb((db) => {
    const existing = db.prepare('SELECT * FROM specs WHERE id = ?').get(n);
    if (!existing) return null;
    if (sets.length) db.prepare(`UPDATE specs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, n);
    return specOut(db.prepare('SELECT * FROM specs WHERE id = ?').get(n));
  });
}

// ------------------------------------------------------------------ items
export function listItems(kind = null) {
  return withDb((db) => {
    const rows = kind
      ? db.prepare('SELECT * FROM items WHERE kind = ? ORDER BY sort ASC, id ASC').all(String(kind))
      : db.prepare('SELECT * FROM items ORDER BY sort ASC, id ASC').all();
    return rows.map(itemOut);
  }, true);
}

export function createItem({ kind, title, body = '', status = 'todo', meta = '{}' } = {}) {
  if (!ITEM_KINDS.includes(kind)) invalid(`kind must be one of ${ITEM_KINDS.join(', ')}`);
  const t = reqStr(title, { label: 'title', trim: true, min: 1, max: 160 });
  const b = reqStr(body, { label: 'body', max: 2000, fallback: '' });
  const s = reqStr(status, { label: 'status', min: 1, max: 40, fallback: 'todo' });
  const m = reqStr(meta, { label: 'meta', max: 4000, fallback: '{}' });
  return withDb((db) => {
    // App semantics (addItem): sort = last sibling OF THE SAME KIND + 1.
    const last = db.prepare('SELECT sort FROM items WHERE kind = ? ORDER BY sort ASC').all(kind);
    const nextSort = (last.length ? Number(last[last.length - 1].sort) : 0) + 1;
    const info = db.prepare('INSERT INTO items (kind, title, body, status, sort, meta, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(kind, t, b, s, nextSort, m, Date.now());
    return itemOut(db.prepare('SELECT * FROM items WHERE id = ?').get(Number(info.lastInsertRowid)));
  });
}

export function updateItem(id, patch = {}) {
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const sets = [];
  const vals = [];
  if (patch.title !== undefined) { sets.push('title = ?'); vals.push(reqStr(patch.title, { label: 'title', trim: true, min: 1, max: 160 })); }
  if (patch.body !== undefined) { sets.push('body = ?'); vals.push(reqStr(patch.body, { label: 'body', max: 2000 })); }
  if (patch.status !== undefined) { sets.push('status = ?'); vals.push(reqStr(patch.status, { label: 'status', min: 1, max: 40 })); }
  if (patch.sort !== undefined) {
    const s = Number(patch.sort);
    if (!Number.isInteger(s) || s < 0 || s > 9999) invalid('sort must be an integer between 0 and 9999');
    sets.push('sort = ?'); vals.push(s);
  }
  if (patch.meta !== undefined) { sets.push('meta = ?'); vals.push(reqStr(patch.meta, { label: 'meta', max: 4000 })); }
  return withDb((db) => {
    const existing = db.prepare('SELECT * FROM items WHERE id = ?').get(n);
    if (!existing) return null;
    if (sets.length) db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, n);
    return itemOut(db.prepare('SELECT * FROM items WHERE id = ?').get(n));
  });
}
