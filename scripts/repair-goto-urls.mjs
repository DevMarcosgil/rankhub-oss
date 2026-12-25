#!/usr/bin/env node
// Resolves Google goto links stored in rank_runs (url and top10) to the real pages (D-471, D-473).
//   node scripts/repair-goto-urls.mjs --count-only         rows and goto links to repair; sends nothing, writes nothing
//   node scripts/repair-goto-urls.mjs                      dry run (the default): SENDS the goto requests, reports, writes nothing
//   node scripts/repair-goto-urls.mjs --apply              sends the requests and writes the rows whose links resolved
//   node scripts/repair-goto-urls.mjs --limit 100          at most 100 goto requests this run (default 200)
//   node scripts/repair-goto-urls.mjs --project 3          one project only
// Uses DATABASE_URL like every script here. Each request is one GET to www.google.com/goto from this machine, and the
// cache of resolved links lives only in this process: a dry run followed by --apply sends every request twice. So
// start with --count-only, then run --apply with a small --limit and rerun later rather than raising it. Rows from
// before #491 also get their position back when the repaired top 10 shows the project's own page. With
// GOTO_RESOLVE not set to on, nothing can be resolved and the script stops. Not run against production by the agent that wrote
// it. Output is counts only.
const { repairArgs, repairGotoRankRuns, GOTO_OFF_MESSAGE } = await import('../src/data/goto-repair.js');
let opts;
try { opts = repairArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
if (!opts.countOnly && String(process.env.GOTO_RESOLVE || '').toLowerCase() !== 'on') { console.error(GOTO_OFF_MESSAGE); process.exit(2); }
const { closePool } = await import('../src/db.js');
try {
  const report = await repairGotoRankRuns(opts);
  console.log(JSON.stringify(report, null, 2));
} finally { await closePool(); }
