// scripts/gates.mjs - rule gates with a ratchet: fail only on violations not frozen in scripts/gates/baseline.json.
//   node scripts/gates.mjs                 JSON report, exit 1 on new violations (CI)
//   --changed                              only report files changed vs origin/main (plus uncommitted/untracked)
//   --human                                readable table instead of JSON
//   --accept "<reason>"                    freeze the current new violations (the reason shows in the PR diff)
//   --prune                                drop baseline entries that are fixed
//   --root <dir>                           repo root (default: cwd)
//   --stop-hook                            Claude Code Stop hook: block once on new violations in changed files
//   --all-files                            with --changed/--stop-hook: check every file (no git)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFacts, baselinePath } from './gates/facts.mjs';
import { compare, accept, prune } from './gates/ratchet.mjs';
import scope from './gates/rules/scope.mjs';
import money from './gates/rules/money.mjs';
import migrations from './gates/rules/migrations.mjs';
import books from './gates/rules/books.mjs';
import tables from './gates/rules/tables.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const valueOf = (f) => {
  const i = args.indexOf(f);
  if (i < 0) return null;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : '';
};
const ROOT = resolve(valueOf('--root') || process.cwd());

function mapViolations(root) {
  if (!existsSync(join(root, 'scripts', 'map.mjs')) || !existsSync(join(root, 'docs', 'MAP.md'))) return [];
  const r = spawnSync(process.execPath, ['scripts/map.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? [] : [{ rule: 'map', file: 'docs/MAP.md', line: 0, key: 'map|stale', msg: 'docs/MAP.md is stale', fix: 'run npm run map and commit docs/MAP.md' }];
}

// The type ratchet (tsconfig.json, stage 1: the money math). Like the map check this is never
// baselined: the scoped set must type-check, full stop. Skipped only when the checkout has no
// tsconfig or typescript is not installed (a fixture repo, a bare clone before npm install).
function typeViolations(root) {
  const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(join(root, 'tsconfig.json')) || !existsSync(tscBin)) return [];
  const r = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { cwd: root, encoding: 'utf8' });
  if (r.status === 0) return [];
  const out = [];
  for (const line of String(r.stdout || '').split('\n')) {
    const m = line.match(/^(.+)\((\d+),\d+\): error (TS\d+): (.*)$/);
    if (m) out.push({ rule: 'types', file: m[1], line: Number(m[2]), key: `types|${m[1]}|${m[2]}|${m[3]}`, msg: `${m[3]}: ${m[4]}`, fix: 'add the JSDoc type it asks for (docs/CONVENTIONS.md, "Type ratchet"); never silence it with @ts-nocheck' });
    if (out.length >= 50) break;
  }
  if (!out.length) out.push({ rule: 'types', file: 'tsconfig.json', line: 0, key: 'types|failed', msg: 'tsc failed without a parseable error line', fix: 'run npm run typecheck and read its output' });
  return out;
}

// Files changed on this branch, or null when git cannot tell (then every file is checked: fail closed).
function changedFiles(root) {
  const base = spawnSync('git', ['diff', '--name-only', 'origin/main...HEAD'], { cwd: root, encoding: 'utf8' });
  if (base.status !== 0) {
    console.error('gates: could not diff against origin/main; checking every file');
    return null;
  }
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout || '';
  return new Set([
    ...base.stdout.split('\n'),
    ...git('diff', '--name-only', 'HEAD').split('\n'),
    ...git('ls-files', '--others', '--exclude-standard', 'src', 'migrations', 'scripts/gates').split('\n'),
  ].filter(Boolean));
}

export function run(root = ROOT) {
  const facts = loadFacts(root);
  const static_ = [...scope(facts), ...money(facts), ...migrations(facts), ...books(facts), ...tables(facts)];
  return { facts, violations: static_, map: mapViolations(root), types: typeViolations(root) };
}

export function report({ fresh, fixed, dynamic, baseline }) {
  const out = { ok: fresh.length === 0, total: fresh.length, new: [], more: 0, fixed: fixed.length, dynamic, baseline };
  for (const { rule, file, line, msg, fix } of fresh.slice(0, 20)) {
    out.new.push({ rule, file, line, msg, fix });
    if (JSON.stringify(out).length > 1900) { out.new.pop(); break; }
  }
  out.more = fresh.length - out.new.length;
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { facts, violations, map, types } = run();
  const frozen = (b) => Object.values(b.entries).reduce((n, e) => n + e.count, 0);
  const reason = valueOf('--accept');
  if (reason !== null || has('--prune')) {
    let b = facts.baseline;
    if (reason !== null) {
      if (!reason.trim()) { console.error('--accept needs a reason, e.g. --accept "legacy reads, reviewed 2026-10-12"'); process.exit(2); }
      b = accept(b, compare(violations, b).fresh, reason, new Date().toISOString().slice(0, 10));
    }
    if (has('--prune')) b = prune(b, violations);
    writeFileSync(baselinePath(ROOT), JSON.stringify(b, null, 2) + '\n');
    console.log(JSON.stringify({ ok: true, baseline: frozen(b), cut: b.cut }));
    process.exit(0);
  }
  let { fresh, fixed } = compare(violations, facts.baseline);
  fresh = [...fresh, ...map, ...types]; // a stale map or a broken type ratchet is never baselined
  const stopHook = has('--stop-hook');
  if ((has('--changed') || stopHook) && !has('--all-files')) {
    const changed = changedFiles(ROOT);
    if (changed) fresh = fresh.filter((v) => changed.has(v.file) || v.rule === 'map' || v.rule === 'types' || (v.rule === 'tables' && [...changed].some((f) => f.startsWith('migrations/'))));
  }
  const out = report({ fresh, fixed, dynamic: facts.dynamicCount, baseline: frozen(facts.baseline) });
  const lines = out.new.map((v) => `[${v.rule}] ${v.file}${v.line ? `:${v.line}` : ''}  ${v.msg}\n    fix: ${v.fix}`);
  if (out.more) lines.push(`+${out.more} more (npm run gates -- --human)`);
  if (stopHook) {
    // Claude Code Stop hook: block once so the agent fixes what it just broke; on re-entry let it stop (CI still fails).
    let input = {};
    try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { input = {}; }
    if (!out.ok && input.stop_hook_active) console.error(`gates: still failing, CI will block the PR:\n${lines.join('\n')}`);
    else if (!out.ok) console.log(JSON.stringify({ decision: 'block', reason: `npm run gates found new rule violations in files you changed. Fix them (or, only if truly intended, npm run gates -- --accept "<reason>"):\n${lines.join('\n')}` }));
    process.exit(0);
  }
  if (has('--human')) {
    console.log(out.ok ? 'gates: ok' : 'gates: NEW violations');
    for (const l of lines) console.log(`  ${l}`);
    console.log(`  fixed ${out.fixed} · dynamic (unchecked) ${out.dynamic} · baseline ${out.baseline}`);
  } else {
    console.log(JSON.stringify(out));
  }
  process.exit(out.ok ? 0 : 1);
}
