#!/usr/bin/env node
// Marcos's project consolidation (decided Dec 15, 2026; migration 926): in workspace 1, hide the
// SEO shells and the test sandboxes from the business lists. Nothing is deleted — projects.hidden
// is a display flag, and Settings > Projects (or this script with the keep list) undoes it.
//
//   node scripts/hide-shell-projects.mjs            dry run (the default): verifies and reports
//   node scripts/hide-shell-projects.mjs --apply    writes hidden=1 for the HIDE list
//
// Safety: before any write, every id is checked against the name/domain recorded at decision
// time. A single mismatch aborts the run — the id list is only valid for Marcos's workspace 1
// production database. The KEEP list is asserted visible (hidden=0) in the report; the script
// never touches it. Uses DATABASE_URL like every script here.
const APPLY = process.argv.includes('--apply');
const WORKSPACE_ID = 1;

// Stays visible as businesses (his named keeps, Dec 15, 2026).
const KEEP = new Map([
  [1, 'Acme Property Group'],
  [2, 'Acme Roofing'],
  [4, 'Acme Property Repair'],
  [6, 'Acme Property Services'],
  [9, 'Vivid Auto Colors'],
  [21, 'Sample Community Facility'],
]);

// Hidden: 11 website/SEO shells (0 jobs, 0 contacts — keyword/rank history only) + 3 sandboxes.
// P22 stays fully usable for test writes; it only leaves the business lists.
const HIDE = new Map([
  [13, 'acmelistings.example'],
  [14, 'acmelistings.example'],
  [15, 'acmedecks.example'],
  [16, 'acmemasonry.example'],
  [17, 'acmetrees.example'],
  [18, 'acmetrees-south.example'],
  [19, 'acmecommercialroof.example'],
  [20, 'test-clickcheck-sandbox.example.com'],
  [22, 'bluegrasstestservices.example.com'],
  [23, 'sandbox-qa-test.example'],
  [24, 'centralbathroomremodel.com'],
  [25, 'bluegrassgutterguards.com'],
  [26, 'odor-less.com'],
  [27, 'acmeworkbooks.example'],
]);

const { q, closePool } = await import('../src/db.js');
try {
  const rows = await q('SELECT id, name, domain, hidden FROM projects WHERE workspace_id = ? ORDER BY id', [WORKSPACE_ID]);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const problems = [];
  for (const [id, name] of KEEP) {
    const r = byId.get(id);
    if (!r) problems.push(`KEEP project ${id} (${name}) is missing from workspace ${WORKSPACE_ID}`);
    else if (r.name !== name) problems.push(`KEEP project ${id}: expected name "${name}", found "${r.name}"`);
  }
  for (const [id, domain] of HIDE) {
    const r = byId.get(id);
    if (!r) problems.push(`HIDE project ${id} (${domain}) is missing from workspace ${WORKSPACE_ID}`);
    else if (r.domain !== domain) problems.push(`HIDE project ${id}: expected domain "${domain}", found "${r.domain}"`);
  }
  const unlisted = rows.filter((r) => !KEEP.has(Number(r.id)) && !HIDE.has(Number(r.id)))
    .map((r) => ({ id: Number(r.id), name: r.name, domain: r.domain, hidden: Number(r.hidden) === 1 }));
  if (problems.length) {
    console.error(JSON.stringify({ ok: false, apply: APPLY, problems }, null, 2));
    process.exitCode = 2;
  } else {
    if (APPLY) {
      await q('UPDATE projects SET hidden = 1 WHERE workspace_id = ? AND id IN (?)', [WORKSPACE_ID, [...HIDE.keys()]]);
    }
    const after = await q('SELECT id, hidden FROM projects WHERE workspace_id = ? ORDER BY id', [WORKSPACE_ID]);
    const state = new Map(after.map((r) => [Number(r.id), Number(r.hidden) === 1]));
    console.log(JSON.stringify({
      ok: true,
      apply: APPLY,
      workspace: WORKSPACE_ID,
      hiddenNow: [...HIDE.keys()].filter((id) => state.get(id)),
      wouldHide: APPLY ? [] : [...HIDE.keys()].filter((id) => !state.get(id)),
      keepVisible: [...KEEP.keys()].filter((id) => !state.get(id)),
      keepWronglyHidden: [...KEEP.keys()].filter((id) => state.get(id)),
      unlistedProjectsLeftAlone: unlisted,
    }, null, 2));
    if ([...KEEP.keys()].some((id) => state.get(id))) process.exitCode = 2;
    if (APPLY && [...HIDE.keys()].some((id) => !state.get(id))) process.exitCode = 2;
  }
} finally { await closePool(); }
