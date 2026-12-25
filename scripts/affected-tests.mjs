#!/usr/bin/env node
// Picks the test files a push needs, so CI does not run the whole suite (about an hour) on every push.
// The full suite still runs before merge (workflow test.yml: ready_for_review and workflow_dispatch).
//
//   node scripts/affected-tests.mjs [base]     base defaults to origin/main
//
// Prints ALL when the change touches shared code, otherwise one test path per line (may be empty).
// Rules, in order:
//   1. A changed file on the SHARED list means ALL.
//      A migration picks nothing by itself: every database test applies all migrations, so a broken
//      one fails whichever tests run, and the ALWAYS set holds a database test.
//   2. A changed test file runs itself.
//   3. A changed source or view file runs every test whose text names it (import path or file stem).
//   4. A changed file no test names runs every test of its area (test/<area>.*.test.js).
//   5. ALWAYS tests run on every push: they catch a new tool, page or MCP name that was not registered.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ALWAYS = ['test/api.catalog.test.js', 'test/mcp-r14.test.js'];

// Shared code: a change here can break any area, so the whole suite runs.
export const SHARED = [
  /^package(-lock)?\.json$/,
  /^\.github\//,
  /^test\/helpers\.js$/,
  /^scripts\/(affected-tests|gates|map|check-playbook)\.mjs$/,
  /^scripts\/lib\//,
  /^src\/(app|server|db|security|auth|config|context|bootstrap|ia|jobs|worker|entitlements|plans|i18n|i18n-es)\.js$/,
  /^src\/index\.cjs$/,
  /^src\/(util|ui|data)\//,
  /^views\/(layout|partials)\//,
];

// Files that never need a test run on their own.
const IGNORED = [/^docs\//, /\.md$/, /^\.gitignore$/];

const AREA = (file) => {
  // src/tools/crm-memberships.js and src/routes/crm-forms.js belong to the area their file name starts with.
  const flat = /^(?:src|views)\/(?:tools|routes)\/([a-z0-9]+)/.exec(file);
  if (flat) return flat[1];
  const m = /^(?:src|views|public)\/([a-z0-9]+)/.exec(file);
  return m ? m[1] : null;
};

/**
 * @param {string[]} changed repo-relative paths, forward slashes
 * @param {{path: string, text: string}[]} tests every test file with its text
 * @returns {{all: boolean, reason?: string, files: string[]}}
 */
export function pick(changed, tests) {
  const files = new Set();
  const known = new Set(tests.map((t) => t.path));
  const real = changed.filter((f) => !IGNORED.some((re) => re.test(f)));
  if (!real.length) return { all: false, files: [] };
  for (const f of real) {
    if (SHARED.some((re) => re.test(f))) return { all: true, reason: f, files: [] };
  }
  for (const f of real) {
    if (/^migrations\//.test(f)) continue;
    if (/^test\/.*\.test\.js$/.test(f)) { if (known.has(f)) files.add(f); continue; }
    if (/^test\//.test(f)) return { all: true, reason: f, files: [] }; // a shared test helper or fixture
    const stem = path.posix.basename(f).replace(/\.(js|mjs|cjs|ejs|css|sql)$/, '');
    const rel = f.replace(/^src\//, '');
    const hits = tests.filter((t) => t.text.includes(rel) || (stem.length > 5 && t.text.includes(stem)));
    if (hits.length) { for (const t of hits) files.add(t.path); continue; }
    const area = AREA(f);
    const areaTests = area ? tests.filter((t) => t.path.startsWith(`test/${area}.`)) : [];
    if (!areaTests.length) return { all: true, reason: `${f} (no test names it and it has no area)`, files: [] };
    for (const t of areaTests) files.add(t.path);
  }
  for (const a of ALWAYS) if (known.has(a)) files.add(a);
  return { all: false, files: [...files].sort() };
}

function main() {
  const base = process.argv[2] || 'origin/main';
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const changed = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: root, encoding: 'utf8' })
    .split('\n').map((s) => s.trim()).filter(Boolean);
  const dir = path.join(root, 'test');
  const tests = readdirSync(dir).filter((n) => n.endsWith('.test.js'))
    .map((n) => ({ path: `test/${n}`, text: readFileSync(path.join(dir, n), 'utf8') }));
  const r = pick(changed.filter((f) => existsSync(path.join(root, f)) || /^test\//.test(f) === false), tests);
  if (r.all) { console.error(`affected-tests: full suite, shared file changed: ${r.reason}`); console.log('ALL'); return; }
  console.error(`affected-tests: ${r.files.length} of ${tests.length} test files for ${changed.length} changed files`);
  for (const f of r.files) console.log(f);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
