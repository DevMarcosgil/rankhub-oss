#!/usr/bin/env node
// One-shot import of the Idea to Launch app's board (its app.db SQLite file,
// today on the Muse VM) into the server-side factory store
// (migration 931: factory_ideas / factory_specs / factory_items).
//
//   node scripts/import-factory-board.mjs --file <app.db> --workspace <id> --project <id>
//
// Dry run by default: reads the file, reports the source counts, writes
// nothing. Pass --apply to write. The import is idempotent — imported rows
// carry their app.db id in source_id under a per-scope unique key, so a
// re-run refreshes the same rows instead of duplicating them — and it
// verifies itself: after writing, the scoped source-row counts in the DB
// must equal the file's counts or the script exits non-zero.
// Uses DATABASE_URL like every script here. Run once, at landing, under
// the orchestrator — never from deploy.
import { readBoardFile, importBoard } from '../src/apps/factory-import.js';
import { q, closePool } from '../src/db.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : null;
};
const file = opt('file');
const workspaceId = Number(opt('workspace'));
const projectId = Number(opt('project'));
const apply = args.includes('--apply');

if (!file || !Number.isInteger(workspaceId) || workspaceId <= 0 || !Number.isInteger(projectId) || projectId <= 0) {
  console.error('usage: node scripts/import-factory-board.mjs --file <app.db> --workspace <id> --project <id> [--apply]');
  process.exit(2);
}

const board = readBoardFile(file);
const source = { ideas: board.ideas.length, specs: board.specs.length, items: board.items.length };
console.log(`source ${file}: ${source.ideas} ideas, ${source.specs} specs, ${source.items} items`);

const proj = await q('SELECT id, workspace_id FROM projects WHERE id = ?', [projectId]);
if (!proj.length || Number(proj[0].workspace_id) !== workspaceId) {
  console.error(`project ${projectId} does not belong to workspace ${workspaceId} — refusing to import into a mismatched scope.`);
  await closePool();
  process.exit(1);
}

if (!apply) {
  console.log(`dry run: would import into workspace ${workspaceId} / project ${projectId}. Re-run with --apply to write.`);
  await closePool();
  process.exit(0);
}

const counts = await importBoard({ workspaceId, projectId }, board);
console.log(`imported into workspace ${workspaceId} / project ${projectId}: ${counts.ideas} ideas, ${counts.specs} specs, ${counts.items} items`);
await closePool();
if (counts.ideas !== source.ideas || counts.specs !== source.specs || counts.items !== source.items) {
  console.error('COUNT MISMATCH between source file and DB store after import.');
  process.exit(1);
}
console.log('verified: DB counts match the source file.');
