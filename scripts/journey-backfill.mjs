#!/usr/bin/env node
// Back-fills the CRM deal of every existing Field job (spec 2026-10-04-one-journey §3, plan ruling 22).
//   node scripts/journey-backfill.mjs --project <id>            dry run (the default): reports, writes nothing
//   node scripts/journey-backfill.mjs --project <id> --dry-run  the same, said out loud
//   node scripts/journey-backfill.mjs --project <id> --apply    writes
// One project per run; there is no --all. Uses DATABASE_URL like every script here. Run the dry run first and paste
// its JSON into the PR. Output is counts and job ids only (job codes carry the customer's last name), never a
// customer name. Automations are off for the whole run: no workflow event is written and no workflow starts.
const { backfillArgs, backfillProject } = await import('../src/journey-sync.js');
let opts;
try { opts = backfillArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
const { q, closePool } = await import('../src/db.js');
try {
  const [p] = await q('SELECT id, workspace_id, domain FROM projects WHERE id=?', [opts.projectId]);
  if (!p) { console.error(`project ${opts.projectId} not found`); process.exitCode = 2; }
  else {
    const report = await backfillProject({ workspaceId: p.workspace_id, projectId: p.id }, { apply: opts.apply });
    console.log(JSON.stringify({ apply: opts.apply, project: p.id, domain: p.domain, ...report }, null, 2));
  }
} finally { await closePool(); }
