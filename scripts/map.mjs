// scripts/map.mjs - writes docs/MAP.md (routes, tables, tests per src file; migration numbers).
// `--check` exits 1 when the committed map is stale (used in CI).
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { extractRoutes, extractTableCandidates, migrationIndex, testImports, render } from './map/lib.mjs';

const ROOT = process.cwd();
const posix = (p) => relative(ROOT, p).split(sep).join('/');
const walk = (dir) => readdirSync(dir).sort().flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

const migFiles = readdirSync(join(ROOT, 'migrations')).filter((n) => n.endsWith('.sql')).sort()
  .map((name) => ({ name, sql: readFileSync(join(ROOT, 'migrations', name), 'utf8') }));
const mig = migrationIndex(migFiles);
const knownTables = new Set([...mig.tablesByMigration.values()].flat());

const testsBySrc = new Map();
for (const t of readdirSync(join(ROOT, 'test')).filter((n) => n.endsWith('.test.js')).sort()) {
  for (const s of testImports(readFileSync(join(ROOT, 'test', t), 'utf8'))) {
    testsBySrc.set(s, [...(testsBySrc.get(s) || []), `test/${t}`]);
  }
}

const modules = walk(join(ROOT, 'src')).filter((p) => /\.(m?js|cjs)$/.test(p)).map((p) => {
  const src = readFileSync(p, 'utf8');
  const file = posix(p);
  return {
    file,
    routes: extractRoutes(src),
    tables: extractTableCandidates(src).filter((t) => knownTables.has(t)),
    tests: (testsBySrc.get(file) || []).sort(),
  };
});

const out = render({ modules, migrations: mig });
const outIdx = process.argv.indexOf('--out');
const target = outIdx > 0 ? process.argv[outIdx + 1] : join(ROOT, 'docs', 'MAP.md');
if (process.argv.includes('--check')) {
  const cur = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (cur.replace(/\r\n/g, '\n') !== out) {
    console.error(`${posix(target)} is stale: run npm run map`);
    process.exit(1);
  }
} else {
  writeFileSync(target, out);
  console.log(`${posix(target)}: ${modules.length} files scanned, next migration ${mig.next}, duplicates ${mig.duplicates.join(',') || 'none'}`);
}
