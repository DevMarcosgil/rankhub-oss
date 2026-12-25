// Pure parts of scripts/gen_changelog.py (tag precedence, [Unreleased] preservation, PR-branch cache).
// No git repo, gh, network or DB. Skipped (and says so) when python is not on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const py = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);
const opts = { skip: py ? false : 'python not available' };

// Runs a python snippet with the generator imported as `g`; the snippet prints JSON.
function run(snippet) {
  const code = `import sys, json, os; os.environ['GEN_NO_GH']='1'; sys.path.insert(0, ${JSON.stringify(path.join(root, 'scripts'))}); import gen_changelog as g\n${snippet}`;
  const r = spawnSync(py, ['-I', '-'], { input: code, encoding: 'utf8' }); // stdin: Windows argv quoting mangles embedded quotes
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('branch prefix beats everything, including a Claude trailer', opts, () => {
  const out = run(`print(json.dumps([
    g.classify('cursor/x', [], 'Co-Authored-By: Claude <a@b>', 'DevMarcosgil', 'GitHub'),
    g.classify('claude/x', ['Cursor Agent'], '', 'h', 'h'),
    g.classify('codex/x', [], '', 'h', 'h'),
    g.classify('copilot-fix', [], '', 'h', 'h'),
  ]))`);
  assert.deepEqual(out, ['Cursor', 'Claude', 'Other LLM', 'Other LLM']);
});

test('branch commit authors, then trailers, then commit author, else Human', opts, () => {
  const out = run(`print(json.dumps([
    g.classify('feature-x', ['Cursor Agent'], '', 'DevMarcosgil', 'GitHub'),
    g.classify('feature-x', ['Marcos'], 'Co-Authored-By: Claude Opus <n@a>', 'DevMarcosgil', 'GitHub'),
    g.classify('feature-x', [], 'Claude-Session: https://x', 'DevMarcosgil', 'GitHub'),
    g.classify('', [], '', 'Cursor Agent', 'GitHub'),
    g.classify('', [], '', 'Claude Code', 'GitHub'),
    g.classify('', [], '', 'Marcos', 'GitHub'),
    g.classify('', [], 'Co-authored-by: Copilot <c@x>', 'Marcos', 'GitHub'),
  ]))`);
  assert.deepEqual(out, ['Cursor', 'Claude', 'Claude', 'Cursor', 'Claude', 'Human', 'Other LLM']);
});

test('[Unreleased] bullets are preserved; placeholder-only stays the placeholder', opts, () => {
  const out = run(String.raw`
t1 = "# Changelog\n\n## [Unreleased]\n\n- [Human] keep me\n- [Claude] and me\n\n## [2026.10.09] - 2026-10-09\n\n- x\n"
bt = chr(96)
t2 = "# Changelog\n\n## [Unreleased]\n\n- Nothing merged to " + bt + "main" + bt + " yet beyond the latest version below.\n\n## [2026.10.09] - 2026-10-09\n"
print(json.dumps([g.unreleased_block(t1), g.unreleased_block(t2), g.unreleased_block(''), g.unreleased_block('no heading')]))`);
  assert.deepEqual(out[0], ['- [Human] keep me', '- [Claude] and me']);
  assert.deepEqual(out[1], ['- Nothing yet.']);
  assert.deepEqual(out[2], ['- Nothing yet.']);
  assert.deepEqual(out[3], ['- Nothing yet.']);
});

test('PR to branch resolves through the committed cache first (no gh)', opts, () => {
  const out = run(`
c = {'168': 'cursor/field-books-owner-requests-1991'}
print(json.dumps([g.resolve_pr_branch('168', c), g.resolve_pr_branch('999', c, use_gh=False), c]))`);
  assert.equal(out[0], 'cursor/field-books-owner-requests-1991');
  assert.equal(out[1], '');
  assert.deepEqual(Object.keys(out[2]), ['168']);
});

test('committed cache is seeded with the ground-truth Cursor/Claude PRs', () => {
  const c = JSON.parse(fs.readFileSync(path.join(root, 'docs/project/pr-branches.json'), 'utf8'));
  assert.equal(c['168'], 'cursor/field-books-owner-requests-1991');
  assert.equal(c['169'], 'cursor/job-status-ar-paid-1991');
  assert.equal(c['153'], 'claude/first-job-review-request');
  assert.equal(c['1'], 'claude/project-thread-yrn173');
  const live = JSON.parse(fs.readFileSync(path.join(root, 'docs/project/live.json'), 'utf8'));
  assert.equal(typeof live.sha, 'string');
  assert.equal(typeof live.migrations, 'number');
});
