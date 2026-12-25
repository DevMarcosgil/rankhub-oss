// test/docs.plan-audit.test.js - no database, no network. The plan-takeoff docs must match the repo, so a stale table cannot recur.
//
// Rules (Bluebeam lane 1, plan takeoff):
//   1. The Counts table in docs/BLUEBEAM-GAP-AUDIT.md equals the grep counts over the BB-[A-I] rows (the lying-gate rule: a stale table fails).
//   2. Every BB-A row marked DONE names evidence paths (src/, test/, public/, migrations/) and each exists on disk.
//   3. docs/API.md has the Plan takeoff section and names all seven actions.
//   4. CHANGELOG.md's archived 2026.12.03 notes retain Plan takeoff and migration 335; newer releases need not repeat them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(f, 'utf8');
const AUDIT = read('docs/BLUEBEAM-GAP-AUDIT.md');
const rows = AUDIT.split(/\r?\n/).filter(l => /^\| BB-[A-I][0-9]+ \|/.test(l));
const cells = (l) => l.split('|').slice(1, -1).map(s => s.trim());
const count = (status) => rows.filter(l => cells(l)[2] === status).length;

test('Counts table equals the row counts', () => {
  const m = AUDIT.match(/\| DONE \| PARTIAL \| MISSING \| SKIP \(in A–I\) \|\r?\n\|[-| ]+\|\r?\n\| (\d+) \| (\d+) \| (\d+) \| (\d+) \|/);
  assert.ok(m, 'Counts table not found');
  const table = m.slice(1).map(Number);
  const real = ['DONE', 'PARTIAL', 'MISSING', 'SKIP'].map(count);
  assert.deepEqual(table, real, `Counts table ${table} but rows say ${real}`);
});

test('every DONE BB-A row names evidence paths that exist', () => {
  const done = rows.filter(l => /^\| BB-A/.test(l) && cells(l)[2] === 'DONE');
  assert.ok(done.length >= 2);
  for (const l of done) {
    const c = cells(l);
    // A bare file name (older rows: `measure.js`) is resolved under src/field/.
    const paths = c.slice(3).join('|').split('`').filter((_, i) => i % 2 === 1).filter(t => /^(src|test|public|migrations)\//.test(t) || /^[\w-]+\.js$/.test(t)).map(t => (t.includes('/') ? t : `src/field/${t}`));
    assert.ok(paths.length > 0, `${c[0]} is DONE with no evidence path`);
    for (const p of paths) {
      if (!p.includes('*')) { assert.ok(fs.existsSync(p), `${c[0]} evidence path missing: ${p}`); continue; }
      const dir = p.slice(0, p.lastIndexOf('/')); const re = new RegExp('^' + p.slice(p.lastIndexOf('/') + 1).replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$');
      assert.ok(fs.readdirSync(dir).some(n => re.test(n)), `${c[0]} evidence glob matches nothing: ${p}`);
    }
  }
});

test('API.md documents plan takeoff with all seven actions', () => {
  const api = read('docs/API.md');
  assert.ok(api.includes('### Plan takeoff (`field/plan`)'));
  for (const a of ['plan-open', 'plan-status', 'plan-scale', 'plan-save', 'plan-draft', 'plan-draft-read', 'plan-reraster']) assert.ok(api.includes('`' + a + '`'), `API.md misses ${a}`);
});

test('CHANGELOG archived release notes mention the plan takeoff', () => {
  const cl = read('CHANGELOG.md').replace(/\r\n/g, '\n');
  // Owning contract: f9d4550b archived these notes under 2026.12.03. This is
  // historical note membership, not a claim about the feature's deployment date.
  // Only the next dated heading ends the span; legacy imported Unreleased
  // headings inside that archive remain untouched.
  const archived = (text) => {
    const headings = [...text.matchAll(/^## \[(\d{4}\.\d{2}\.\d{2}(?:\.\d+)?)\][^\n]*$/gm)];
    const index = headings.findIndex(heading => heading[1] === '2026.12.03');
    return index < 0 ? '' : text.slice(headings[index].index, headings[index + 1]?.index ?? text.length);
  };
  const cur = archived(cl);
  assert.match(cur, /^## \[2026\.12\.03\]/);
  assert.match(cur, /Plan takeoff/);
  assert.match(cur, /migration 335/);
  assert.match(cur, /Plan takeoff[^\n]*\bmigration 335\b/);
  assert.doesNotMatch(cl, /Nothing yet\./);
  assert.doesNotMatch(archived('## [2026.12.17]\nPlan takeoff migration 335\n## [2026.12.03]\nOther archived notes\n'), /Plan takeoff|migration 335/, 'a newer release cannot satisfy the archived note');
  assert.doesNotMatch(archived('## [2026.12.03]\nOther archived notes\n## [2026.10.31]\nPlan takeoff migration 335\n'), /Plan takeoff|migration 335/, 'the next dated release cannot satisfy the archived note');
});
