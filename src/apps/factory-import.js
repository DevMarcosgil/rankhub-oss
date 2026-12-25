// App Factory board import (Phase 6.1 follow-up, 2026-12-24): the one-shot
// move of the Idea to Launch app's existing board — today a SQLite file
// (app.db) on the Muse VM — into the server-side store
// (src/apps/factory-db-store.js, migration 931) for one workspace+project.
//
// Idempotent by construction: every imported row carries its app.db id in
// source_id, and (workspace_id, project_id, source_id) is unique, so
// re-running the import refreshes the same rows in place instead of
// duplicating them; rows created natively in the DB store (source_id NULL)
// are never touched. Spec→idea links are remapped through the imported
// idea ids. created_at is preserved from the source rows.
//
// Ops entry point: scripts/import-factory-board.mjs. The import is NOT run
// by deploy and NOT run by this module's import — it runs once, at landing,
// under the orchestrator, against the live file.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { q, one } from '../db.js';

const require = createRequire(import.meta.url);

// Reads the app's own tables RAW (including ideas.sort, which the shaped
// store outputs omit) — read-only, and like factory-store.js it never
// creates a missing file.
export function readBoardFile(file) {
  if (!file || !fs.existsSync(file)) {
    throw Object.assign(new Error(`factory_store_not_found: ${file} does not exist — refusing to create a second store.`), { code: 'factory_store_not_found' });
  }
  let DatabaseSyncImpl;
  try { ({ DatabaseSync: DatabaseSyncImpl } = require('node:sqlite')); }
  catch (e) { throw Object.assign(new Error(`factory_store_unavailable: node:sqlite could not be loaded on this host (${e.message}).`), { code: 'factory_store_unavailable' }); }
  const db = new DatabaseSyncImpl(file, { readOnly: true });
  try {
    return {
      ideas: db.prepare('SELECT id, title, pitch, stage, notes, campaign_id, sort, created_at FROM ideas ORDER BY id ASC').all(),
      specs: db.prepare('SELECT id, title, content, idea_id, created_at FROM specs ORDER BY id ASC').all(),
      items: db.prepare('SELECT id, kind, title, body, status, sort, meta, created_at FROM items ORDER BY id ASC').all(),
    };
  } finally { db.close(); }
}

export async function importBoard(scope, board) {
  const workspaceId = Number(scope?.workspaceId);
  const projectId = Number(scope?.projectId);
  if (!Number.isInteger(workspaceId) || workspaceId <= 0 || !Number.isInteger(projectId) || projectId <= 0) {
    throw Object.assign(new Error('invalid_args: a workspace and project scope is required'), { code: 'invalid_args' });
  }
  const at = (ms) => new Date(Number(ms));

  const ideaIdBySource = new Map();
  for (const r of board.ideas || []) {
    await q(`INSERT INTO factory_ideas (workspace_id, project_id, source_id, title, pitch, stage, notes, campaign_id, sort, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE title = VALUES(title), pitch = VALUES(pitch), stage = VALUES(stage),
               notes = VALUES(notes), campaign_id = VALUES(campaign_id), sort = VALUES(sort), created_at = VALUES(created_at)`,
      [workspaceId, projectId, Number(r.id), r.title, r.pitch ?? '', r.stage ?? 'explore', r.notes ?? '',
       r.campaign_id == null ? null : Number(r.campaign_id), Number(r.sort) || 0, at(r.created_at)]);
    const row = await one('SELECT id FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND source_id = ?', [workspaceId, projectId, Number(r.id)]);
    ideaIdBySource.set(Number(r.id), Number(row.id));
  }
  for (const r of board.specs || []) {
    const ideaId = r.idea_id == null ? null : (ideaIdBySource.get(Number(r.idea_id)) ?? null);
    await q(`INSERT INTO factory_specs (workspace_id, project_id, source_id, title, content, idea_id, created_at)
             VALUES (?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE title = VALUES(title), content = VALUES(content), idea_id = VALUES(idea_id), created_at = VALUES(created_at)`,
      [workspaceId, projectId, Number(r.id), r.title, r.content, ideaId, at(r.created_at)]);
  }
  for (const r of board.items || []) {
    await q(`INSERT INTO factory_items (workspace_id, project_id, source_id, kind, title, body, status, sort, meta, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE kind = VALUES(kind), title = VALUES(title), body = VALUES(body),
               status = VALUES(status), sort = VALUES(sort), meta = VALUES(meta), created_at = VALUES(created_at)`,
      [workspaceId, projectId, Number(r.id), r.kind, r.title, r.body ?? '', r.status ?? 'todo', Number(r.sort) || 0, r.meta ?? '{}', at(r.created_at)]);
  }

  // Counts are for THIS board's source ids in the target scope — the
  // verification the caller wants (every source row landed exactly once),
  // unaffected by rows an earlier, different import may have placed there.
  const countIn = async (table, rows) => {
    const ids = (rows || []).map((r) => Number(r.id));
    if (!ids.length) return 0;
    const row = await one(`SELECT COUNT(*) AS c FROM ${table} WHERE workspace_id = ? AND project_id = ? AND source_id IN (${ids.map(() => '?').join(',')})`, [workspaceId, projectId, ...ids]);
    return Number(row.c);
  };
  return { ideas: await countIn('factory_ideas', board.ideas), specs: await countIn('factory_specs', board.specs), items: await countIn('factory_items', board.items) };
}
