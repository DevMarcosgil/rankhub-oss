// App Factory work records — the SERVER-SIDE store (Phase 6.1 follow-up,
// 2026-12-24): the same ideas / specs / board items the Idea to Launch app
// keeps, in the production database (migration 931: factory_ideas /
// factory_specs / factory_items), scoped by workspace_id + project_id.
//
// Why: Phase 6.1's store is the app's own SQLite file, reached through
// FACTORY_DB_PATH — a file that lives on the Muse VM, while production
// runs elsewhere, so in production the apps/factory tool could only answer
// an honest `needs` state. These tables end that: with FACTORY_DB_PATH
// unset, the tool reads and writes here, per project, like every other
// RankHub record. Record shapes, orderings, defaults and validation limits
// are IDENTICAL to src/apps/factory-store.js (the app's semantics); the
// validators are shared, not copied.
//
// Backend selection (pickFactoryBackend): an explicitly configured file
// store wins (Phase 6.1 behavior, unchanged); otherwise the DB store when
// its tables are present; otherwise no backend and the tool answers
// `needs` — it never fabricates records.
import { q, one } from '../db.js';
import { ITEM_KINDS, IDEA_STAGES, invalid, reqStr, optId } from './factory-store.js';

export function pickFactoryBackend({ fileConfigured, dbAvailable }) {
  if (fileConfigured) return 'file';
  if (dbAvailable) return 'db';
  return 'none';
}

let dbProbe = null;
export async function factoryDbAvailable() {
  if (dbProbe !== null) return dbProbe;
  try {
    // Existence probe only: LIMIT 0 reads no rows; a missing table (migration
    // 931 not applied on this host) is the error this probe exists to catch.
    await q('SELECT 1 FROM factory_ideas WHERE workspace_id = ? LIMIT 0', [-1]);
    dbProbe = true;
  } catch {
    dbProbe = false;
  }
  return dbProbe;
}
export function resetFactoryDbProbe() { dbProbe = null; }

const iso = (v) => new Date(v).toISOString();
const ideaOut = (r) => ({ id: Number(r.id), title: r.title, pitch: r.pitch, stage: r.stage, notes: r.notes, campaign_id: r.campaign_id == null ? null : Number(r.campaign_id), created_at: iso(r.created_at) });
const specOut = (r) => ({ id: Number(r.id), title: r.title, content: r.content, idea_id: r.idea_id == null ? null : Number(r.idea_id), created_at: iso(r.created_at) });
const itemOut = (r) => ({ id: Number(r.id), kind: r.kind, title: r.title, body: r.body, status: r.status, sort: Number(r.sort), meta: r.meta, created_at: iso(r.created_at) });

function scopeOf(scope) {
  const workspaceId = Number(scope?.workspaceId);
  const projectId = Number(scope?.projectId);
  if (!Number.isInteger(workspaceId) || workspaceId <= 0 || !Number.isInteger(projectId) || projectId <= 0) {
    invalid('a workspace and project scope is required');
  }
  return { workspaceId, projectId };
}

// ------------------------------------------------------------------ ideas
export async function listIdeas(scope) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = await q('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? ORDER BY sort ASC, id ASC', [workspaceId, projectId]);
  return rows.map(ideaOut);
}

export async function getIdea(scope, id) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const row = await one('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return row ? ideaOut(row) : null;
}

// Factory × GTM merge (Dec 24, 2026): the launch write-back, DB backend —
// the same two idea writes the file store carries (factory-store.js
// setIdeaCampaign/setIdeaStage), same validation and return shape. When
// an idea is launched, its campaign (a gtm_campaigns row in the main
// store) is recorded on the idea row and the stage advances to 'launch'.
export async function setIdeaCampaign(scope, id, campaignId) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const cid = optId(campaignId, 'campaign_id');
  if (cid == null) invalid('campaign_id is required');
  const existing = await one('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  if (!existing) return null;
  await q('UPDATE factory_ideas SET campaign_id = ? WHERE workspace_id = ? AND project_id = ? AND id = ?', [cid, workspaceId, projectId, n]);
  const row = await one('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return ideaOut(row);
}

export async function setIdeaStage(scope, id, stage) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  if (!IDEA_STAGES.includes(stage)) invalid(`stage must be one of ${IDEA_STAGES.join(', ')}`);
  const existing = await one('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  if (!existing) return null;
  await q('UPDATE factory_ideas SET stage = ? WHERE workspace_id = ? AND project_id = ? AND id = ?', [stage, workspaceId, projectId, n]);
  const row = await one('SELECT * FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return ideaOut(row);
}

// ------------------------------------------------------------------ specs
export async function listSpecs(scope) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = await q('SELECT * FROM factory_specs WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC', [workspaceId, projectId]);
  return rows.map(specOut);
}

export async function createSpec(scope, { title, content, idea_id = null } = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  const t = reqStr(title, { label: 'title', trim: true, min: 1, max: 120 });
  const c = reqStr(content, { label: 'content', min: 1, max: 8000 });
  const ideaId = optId(idea_id, 'idea_id');
  const info = await q('INSERT INTO factory_specs (workspace_id, project_id, title, content, idea_id, created_at) VALUES (?,?,?,?,?,?)',
    [workspaceId, projectId, t, c, ideaId, new Date()]);
  const row = await one('SELECT * FROM factory_specs WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, Number(info.insertId)]);
  return specOut(row);
}

export async function updateSpec(scope, id, patch = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  const n = optId(id, 'id');
  if (n == null) invalid('id is required');
  const sets = [];
  const vals = [];
  if (patch.title !== undefined) { sets.push('title = ?'); vals.push(reqStr(patch.title, { label: 'title', trim: true, min: 1, max: 120 })); }
  if (patch.content !== undefined) { sets.push('content = ?'); vals.push(reqStr(patch.content, { label: 'content', min: 1, max: 8000 })); }
  if (patch.idea_id !== undefined) { sets.push('idea_id = ?'); vals.push(optId(patch.idea_id, 'idea_id')); }
  const existing = await one('SELECT * FROM factory_specs WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  if (!existing) return null;
  if (sets.length) await q(`UPDATE factory_specs SET ${sets.join(', ')} WHERE workspace_id = ? AND project_id = ? AND id = ?`, [...vals, workspaceId, projectId, n]);
  const row = await one('SELECT * FROM factory_specs WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return specOut(row);
}

// ------------------------------------------------------------------ items
export async function listItems(scope, kind = null) {
  const { workspaceId, projectId } = scopeOf(scope);
  const rows = kind
    ? await q('SELECT * FROM factory_items WHERE workspace_id = ? AND project_id = ? AND kind = ? ORDER BY sort ASC, id ASC', [workspaceId, projectId, String(kind)])
    : await q('SELECT * FROM factory_items WHERE workspace_id = ? AND project_id = ? ORDER BY sort ASC, id ASC', [workspaceId, projectId]);
  return rows.map(itemOut);
}

export async function createItem(scope, { kind, title, body = '', status = 'todo', meta = '{}' } = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
  if (!ITEM_KINDS.includes(kind)) invalid(`kind must be one of ${ITEM_KINDS.join(', ')}`);
  const t = reqStr(title, { label: 'title', trim: true, min: 1, max: 160 });
  const b = reqStr(body, { label: 'body', max: 2000, fallback: '' });
  const s = reqStr(status, { label: 'status', min: 1, max: 40, fallback: 'todo' });
  const m = reqStr(meta, { label: 'meta', max: 4000, fallback: '{}' });
  // App semantics (addItem): sort = last sibling OF THE SAME KIND + 1.
  const top = await one('SELECT MAX(sort) AS m FROM factory_items WHERE workspace_id = ? AND project_id = ? AND kind = ?', [workspaceId, projectId, kind]);
  const nextSort = (top && top.m != null ? Number(top.m) : 0) + 1;
  const info = await q('INSERT INTO factory_items (workspace_id, project_id, kind, title, body, status, sort, meta, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [workspaceId, projectId, kind, t, b, s, nextSort, m, new Date()]);
  const row = await one('SELECT * FROM factory_items WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, Number(info.insertId)]);
  return itemOut(row);
}

export async function updateItem(scope, id, patch = {}) {
  const { workspaceId, projectId } = scopeOf(scope);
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
  const existing = await one('SELECT * FROM factory_items WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  if (!existing) return null;
  if (sets.length) await q(`UPDATE factory_items SET ${sets.join(', ')} WHERE workspace_id = ? AND project_id = ? AND id = ?`, [...vals, workspaceId, projectId, n]);
  const row = await one('SELECT * FROM factory_items WHERE workspace_id = ? AND project_id = ? AND id = ?', [workspaceId, projectId, n]);
  return itemOut(row);
}
