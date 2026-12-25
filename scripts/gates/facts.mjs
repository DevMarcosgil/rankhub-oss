// scripts/gates/facts.mjs - everything the rules read, loaded once from a repo root (no git, no DB).
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parseSchema } from './schema.mjs';

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readText = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort(byCodePoint).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

export const baselinePath = (root) => join(root, 'scripts', 'gates', 'baseline.json');

export function loadFacts(root) {
  const posix = (p) => relative(root, p).split(sep).join('/');
  const srcFiles = walk(join(root, 'src')).filter((p) => /\.(m?js|cjs)$/.test(p)).map((p) => ({ file: posix(p), text: readText(p) }));
  const migrations = walk(join(root, 'migrations')).filter((p) => p.endsWith('.sql'))
    .map((p) => ({ name: posix(p).slice('migrations/'.length), sql: readText(p) }))
    .filter((m) => /^\d{3}_/.test(m.name));
  const classes = { shared: {}, via_parent: {}, ...readJson(join(root, 'scripts', 'gates', 'tables.json'), {}) };
  // The cut is fixed when the baseline is first written: migrations at or under it are history, not new work.
  const maxNum = migrations.map((m) => m.name.slice(0, 3)).sort(byCodePoint).pop() || '000';
  const baseline = readJson(baselinePath(root), { cut: maxNum, entries: {} });
  return { root, srcFiles, migrations, schema: parseSchema(migrations), classes, cut: baseline.cut, baseline };
}
