// release.mjs against temp git repos with a local bare "origin" (no DB, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpRoot, git, write, commitAll, repoWithRemote, runNode, refs, rmrf, ROOT } from './_safety-helpers.js';
import { applyChangelog, applyVersions } from '../scripts/safety/release.mjs';

const CHANGELOG = [
  '# Changelog', '', 'intro text', '', '## [Unreleased]', '',
  '- [Claude] Hand written one', '- [Human] Hand written two', '',
  '## [2026.10.05] - 2026-10-05', '', '- Initial (`abc1234`) [Human]', '',
].join('\n');
const VERSIONS = [
  '# Versions', '', 'intro', '',
  '| Version | Date | Last commit | Migrations | Live? |', '|---|---|---|---|---|',
  '| 2026.10.05 | 2026-10-05 | `abc1234` | 1 | LIVE (ops.example.com/healthz) |', '',
].join('\n');

function scenario() {
  const root = tmpRoot();
  const { work, bare } = repoWithRemote(root);
  write(work, 'CHANGELOG.md', CHANGELOG);
  write(work, 'docs/project/VERSIONS.md', VERSIONS);
  write(work, 'docs/project/live.json', '{"sha":"abc1234","migrations":1}\n');
  write(work, 'migrations/001_init.sql', '-- init\n');
  commitAll(work, 'initial', { date: '2026-10-05T12:00:00Z' });
  write(work, 'migrations/002_two.sql', '-- two\n');
  write(work, 'src/a.js', 'a\n');
  const c2 = commitAll(work, 'second', { date: '2026-10-09T12:00:00Z' });
  git(work, ['push', '-q', 'origin', 'main']);
  git(work, ['switch', '-q', '-c', 'release-prep']);
  return { root, work, bare, c2 };
}
const rel = (s, args, env) => runNode('release.mjs', ['--repo', s.work, ...args], { env });
const read = (s, f) => fs.readFileSync(path.join(s.work, f), 'utf8');
const tagType = (repo, tag) => git(repo, ['cat-file', '-t', `refs/tags/${tag}`]).trim();

test('first release: annotated tag on the deployed commit (not the changelog commit), changelog section, [Unreleased] reset, VERSIONS row; only the tag is pushed', () => {
  const s = scenario();
  try {
    const remoteBefore = refs(s.bare);
    const headBefore = git(s.work, ['rev-parse', 'HEAD']).trim();
    const r = rel(s, ['--sha', s.c2]);
    assert.equal(r.status, 0, r.all);

    assert.equal(tagType(s.work, 'v2026.10.09'), 'tag', 'tag must be annotated');
    assert.equal(git(s.work, ['rev-parse', 'v2026.10.09^{commit}']).trim(), s.c2, 'tag must point at the deployed commit');
    const head = git(s.work, ['rev-parse', 'HEAD']).trim();
    assert.notEqual(head, s.c2, 'a changelog commit exists on the branch');
    assert.notEqual(git(s.work, ['rev-parse', 'v2026.10.09^{commit}']).trim(), head, 'tag must NOT be on the changelog commit');
    assert.equal(git(s.work, ['rev-parse', 'HEAD~1']).trim(), headBefore);
    assert.equal(git(s.work, ['log', '-1', '--format=%s']).trim(), 'release v2026.10.09');
    assert.deepEqual(git(s.work, ['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort(),
      ['CHANGELOG.md', 'docs/project/VERSIONS.md', 'docs/project/live.json']);
    assert.doesNotMatch(git(s.work, ['log', '-1', '--format=%B']), /Co-Authored-By/);

    const cl = read(s, 'CHANGELOG.md');
    assert.match(cl, /## \[Unreleased\]\n\n- Nothing yet\.\n\n## \[2026\.10\.09\] - 2026-10-09\n\n- \[Claude\] Hand written one\n- \[Human\] Hand written two\n\n## \[2026\.10\.05\]/);
    const v = read(s, 'docs/project/VERSIONS.md').split('\n');
    const sep = v.findIndex((l) => l.startsWith('|---'));
    assert.equal(v[sep + 1], `| 2026.10.09 | 2026-10-09 | \`${s.c2.slice(0, 7)}\` | 2 | LIVE (ops.example.com/healthz) |`);
    assert.ok(!/LIVE/.test(v[sep + 2]), 'older row loses the LIVE mark');
    assert.deepEqual(JSON.parse(read(s, 'docs/project/live.json')), { sha: s.c2.slice(0, 7), migrations: 2 });

    // remote: exactly one new ref, the tag; no branch pushed, main untouched
    const added = refs(s.bare).split('\n').filter((l) => !remoteBefore.split('\n').includes(l));
    assert.equal(added.length, 1, added.join(' | '));
    assert.match(added[0], /^refs\/tags\/v2026\.10\.09 /);
    assert.match(r.out, /pushed refs\/tags\/v2026\.10\.09/);
    assert.match(r.out, /branch NOT pushed/);
  } finally { rmrf(s.root); }
});

test('second release the same day gets .2 and an empty [Unreleased] says so; the same sha twice is a no-op', () => {
  const s = scenario();
  try {
    assert.equal(rel(s, ['--sha', s.c2]).status, 0);
    // a new commit lands on main on the same day
    git(s.work, ['switch', '-q', 'main']);
    write(s.work, 'src/b.js', 'b\n');
    const c3 = commitAll(s.work, 'third', { date: '2026-10-09T18:00:00Z' });
    git(s.work, ['push', '-q', 'origin', 'main']);
    git(s.work, ['switch', '-q', 'release-prep']);
    const r2 = rel(s, ['--sha', c3]);
    assert.equal(r2.status, 0, r2.all);
    assert.equal(git(s.work, ['rev-parse', 'v2026.10.09.2^{commit}']).trim(), c3);
    const cl = read(s, 'CHANGELOG.md');
    assert.match(cl, /## \[Unreleased\]\n\n- Nothing yet\.\n\n## \[2026\.10\.09\.2\] - 2026-10-09\n\n- No hand-written entries; see the commit list\.\n\n## \[2026\.10\.09\] - 2026-10-09\n\n- \[Claude\] Hand written one/);
    assert.match(read(s, 'docs/project/VERSIONS.md'), /\| 2026\.10\.09\.2 \| 2026-10-09 \|/);

    // same sha again: no new tag, no new commit, files unchanged
    const head = git(s.work, ['rev-parse', 'HEAD']).trim();
    const tags = git(s.work, ['tag', '-l']);
    const clBefore = read(s, 'CHANGELOG.md');
    const r3 = rel(s, ['--sha', c3]);
    assert.equal(r3.status, 0, r3.all);
    assert.match(r3.out, /already released as v2026\.10\.09\.2/);
    assert.equal(git(s.work, ['rev-parse', 'HEAD']).trim(), head);
    assert.equal(git(s.work, ['tag', '-l']), tags);
    assert.equal(read(s, 'CHANGELOG.md'), clBefore);
  } finally { rmrf(s.root); }
});

test('refuses a commit that is not on origin/main (nothing tagged, nothing written)', () => {
  const s = scenario();
  try {
    write(s.work, 'src/side.js', 'side\n');
    const side = commitAll(s.work, 'side work not on main');
    git(s.work, ['push', '-q', 'origin', 'release-prep']);
    const clBefore = read(s, 'CHANGELOG.md');
    const r = rel(s, ['--sha', side]);
    assert.equal(r.status, 1, r.all);
    assert.match(r.err, /REFUSED.*not reachable from origin\/main/);
    assert.equal(git(s.work, ['tag', '-l']).trim(), '');
    assert.equal(read(s, 'CHANGELOG.md'), clBefore);
    assert.equal(git(s.work, ['rev-parse', 'HEAD']).trim(), side, 'no commit made');
    const bogus = rel(s, ['--sha', 'deadbeefdeadbeef']);
    assert.equal(bogus.status, 1);
  } finally { rmrf(s.root); }
});

test('on main: files are written, nothing is committed, no branch is pushed; the tag is still created and pushed', () => {
  const s = scenario();
  try {
    git(s.work, ['switch', '-q', 'main']);
    const head = git(s.work, ['rev-parse', 'HEAD']).trim();
    const remoteMain = git(s.bare, ['rev-parse', 'refs/heads/main']);
    const r = rel(s, ['--sha', s.c2]);
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /on main: .*nothing committed/);
    assert.equal(git(s.work, ['rev-parse', 'HEAD']).trim(), head, 'no commit on main');
    assert.match(git(s.work, ['status', '--porcelain']), / M CHANGELOG\.md/);
    assert.match(read(s, 'CHANGELOG.md'), /## \[2026\.10\.09\] - 2026-10-09/);
    assert.equal(git(s.bare, ['rev-parse', 'refs/heads/main']), remoteMain, 'remote main untouched');
    assert.equal(git(s.bare, ['rev-parse', 'v2026.10.09^{commit}']).trim(), s.c2);
  } finally { rmrf(s.root); }
});

test('detached HEAD (the deploy checkout): nothing written, git status --short empty, annotated tag pushed; section + VERSIONS row go into the tag message and the report', () => {
  const s = scenario();
  try {
    git(s.work, ['switch', '-q', '--detach', s.c2]);
    const remoteMain = git(s.bare, ['rev-parse', 'refs/heads/main']);
    const clBefore = read(s, 'CHANGELOG.md');
    const r = rel(s, ['--sha', s.c2]);
    assert.equal(r.status, 0, r.all);
    assert.equal(git(s.work, ['status', '--short']), '', 'deploy checkout must be clean after release');
    assert.equal(read(s, 'CHANGELOG.md'), clBefore);
    assert.equal(git(s.work, ['rev-parse', 'HEAD']).trim(), s.c2, 'no commit made');
    assert.equal(tagType(s.work, 'v2026.10.09'), 'tag');
    assert.equal(git(s.bare, ['rev-parse', 'v2026.10.09^{commit}']).trim(), s.c2, 'tag pushed');
    assert.equal(git(s.bare, ['rev-parse', 'refs/heads/main']), remoteMain, 'remote main untouched');
    const msg = git(s.work, ['for-each-ref', '--format=%(contents)', 'refs/tags/v2026.10.09']);
    assert.ok(msg.includes('## [2026.10.09] - 2026-10-09\n\n- [Claude] Hand written one\n- [Human] Hand written two'), msg);
    assert.ok(msg.includes(`| 2026.10.09 | 2026-10-09 | \`${s.c2.slice(0, 7)}\` | 2 |`), msg);
    assert.match(r.out, /detached HEAD: nothing written/);
    assert.match(r.out, /- \[Claude\] Hand written one/);
    assert.match(r.out, /\| 2026\.10\.09 \| 2026-10-09 \|/);
  } finally { rmrf(s.root); }
});

test('--no-push leaves the remote without the tag; --dry-run changes nothing at all', () => {
  const s = scenario();
  try {
    const remoteBefore = refs(s.bare);
    const clBefore = read(s, 'CHANGELOG.md');
    const head = git(s.work, ['rev-parse', 'HEAD']).trim();
    const d = rel(s, ['--sha', s.c2, '--dry-run']);
    assert.equal(d.status, 0, d.all);
    assert.match(d.out, /DRY RUN: would release v2026\.10\.09/);
    assert.equal(read(s, 'CHANGELOG.md'), clBefore);
    assert.equal(git(s.work, ['tag', '-l']).trim(), '');
    assert.equal(git(s.work, ['rev-parse', 'HEAD']).trim(), head);
    assert.equal(refs(s.bare), remoteBefore);

    const r = rel(s, ['--sha', s.c2, '--no-push']);
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /NOT PUSHED \(--no-push\)/);
    assert.equal(tagType(s.work, 'v2026.10.09'), 'tag');
    assert.equal(refs(s.bare), remoteBefore, 'remote must be untouched');
  } finally { rmrf(s.root); }
});

test('refuses when the version tag already exists on the remote for another commit', () => {
  const s = scenario();
  try {
    // another clone publishes v2026.10.09 on an unrelated commit this clone has not fetched
    const other = path.join(s.root, 'other');
    git(s.root, ['clone', '-q', s.bare, other]);
    git(other, ['config', 'user.name', 'Other']); git(other, ['config', 'user.email', 'o@example.test']);
    git(other, ['switch', '-q', '--detach', 'HEAD']);
    write(other, 'x.txt', 'x\n');
    git(other, ['add', '-A']); git(other, ['commit', '-q', '-m', 'unrelated']);
    git(other, ['tag', '-a', 'v2026.10.09', '-m', 'taken']);
    git(other, ['push', '-q', 'origin', 'refs/tags/v2026.10.09']);
    assert.equal(git(s.work, ['tag', '-l']).trim(), '');
    const clBefore = read(s, 'CHANGELOG.md');
    const r = rel(s, ['--sha', s.c2]);
    assert.equal(r.status, 1, r.all);
    assert.match(r.err, /REFUSED: tag v2026\.10\.09 already exists on the remote/);
    assert.equal(git(s.work, ['tag', '-l']).trim(), '');
    assert.equal(read(s, 'CHANGELOG.md'), clBefore, 'nothing written on refusal');
  } finally { rmrf(s.root); }
});

test('version date is the commit author date in UTC; --date overrides; default sha is origin/main HEAD', () => {
  const s = scenario();
  try {
    git(s.work, ['switch', '-q', 'main']);
    write(s.work, 'src/late.js', 'late\n');
    // 23:30 at UTC-05:00 is 04:30 UTC the NEXT day
    const late = commitAll(s.work, 'late', { date: '2026-10-09T23:30:00-05:00' });
    git(s.work, ['push', '-q', 'origin', 'main']);
    git(s.work, ['switch', '-q', 'release-prep']);
    const r = rel(s, []);
    assert.equal(r.status, 0, r.all);
    assert.equal(git(s.work, ['rev-parse', 'v2026.10.10^{commit}']).trim(), late);
    const s2 = scenario();
    try {
      const r2 = rel(s2, ['--sha', s2.c2, '--date', '2026-11-01']);
      assert.equal(r2.status, 0, r2.all);
      assert.equal(tagType(s2.work, 'v2026.11.01'), 'tag');
      assert.match(read(s2, 'CHANGELOG.md'), /## \[2026\.11\.01\] - 2026-11-01/);
      assert.equal(rel(s2, ['--date', '11/01/2026']).status, 1);
    } finally { rmrf(s2.root); }
  } finally { rmrf(s.root); }
});

test('RELEASE_TRAILERS=claude adds the trailer to the release commit', () => {
  const s = scenario();
  try {
    const r = rel(s, ['--sha', s.c2, '--no-push'], { RELEASE_TRAILERS: 'claude' });
    assert.equal(r.status, 0, r.all);
    assert.match(git(s.work, ['log', '-1', '--format=%B']), /Co-Authored-By: Claude/);
  } finally { rmrf(s.root); }
});

test('applyChangelog / applyVersions pure behaviour: placeholder-only, same-version section, row replacement', () => {
  const placeholderOnly = applyChangelog('# C\n\n## [Unreleased]\n\n- Nothing merged to `main` yet beyond the latest version below.\n\n## [2026.10.01] - 2026-10-01\n\n- x\n', '2026.10.02', '2026-10-02');
  assert.equal(placeholderOnly.moved, 0);
  assert.match(placeholderOnly.text, /## \[Unreleased\]\n\n- Nothing yet\.\n\n## \[2026\.10\.02\] - 2026-10-02\n\n- No hand-written entries; see the commit list\.\n\n## \[2026\.10\.01\]/);
  // a generated section for the same version already exists: no duplicate heading, bullets go on top of it
  const same = applyChangelog('# C\n\n## [Unreleased]\n\n- [Claude] mine\n\n## [2026.10.09] - 2026-10-09\n\n- generated (`abc1234`) [Human]\n', '2026.10.09', '2026-10-09');
  assert.equal((same.text.match(/## \[2026\.10\.09\]/g) || []).length, 1);
  assert.match(same.text, /## \[2026\.10\.09\] - 2026-10-09\n\n- \[Claude\] mine\n\n?- generated/);
  assert.throws(() => applyChangelog('# no heading', 'v', 'd'), /no "## \[Unreleased\]" heading/);
  const v = applyVersions(VERSIONS, '| 2026.10.05 | 2026-10-05 | `new` | 3 | LIVE (ops.example.com/healthz) |', '2026.10.05');
  assert.equal((v.match(/\| 2026\.10\.05 \|/g) || []).length, 1, 'same version row is replaced, not duplicated');
});

test('--help documents refusal and idempotence', () => {
  const r = runNode('release.mjs', ['--help']);
  assert.equal(r.status, 0);
  assert.match(r.out, /Refuses when the tag already/);
  assert.match(r.out, /already released as/);
});

// ---- deploy.py hook ------------------------------------------------------------------------------------------------
const deployPath = path.join(ROOT, 'scripts', 'deploy.py');

test('STRUCTURE CHECK ONLY (deploy.py text, nothing is executed): non-fatal release call after verify, --no-release flag, usage line', () => {
  const src = fs.readFileSync(deployPath, 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /\[--no-release\]/, 'usage line mentions --no-release');
  assert.match(src, /'--no-release' not in args/);
  assert.match(src, /release\.mjs/);
  assert.match(src, /'--sha', full_sha/);
  assert.match(src, /timeout=60/);
  assert.match(src, /except FileNotFoundError:/);
  assert.match(src, /WARNING: release step exited/);
  // order inside main(): the release call comes after verify() and before the exit, and never replaces the exit status
  const mainSrc = src.slice(src.indexOf('\ndef main():'));
  const iVerify = mainSrc.indexOf('good = verify()');
  const iRelease = mainSrc.indexOf('run_release(deployed_sha)');
  const iExit = mainSrc.lastIndexOf('sys.exit(0 if good else 1)');
  assert.ok(iVerify > 0 && iRelease > iVerify && iExit > iRelease, 'release runs after verify and before the final exit');
  assert.doesNotMatch(mainSrc.slice(iRelease, iExit), /sys\.exit/, 'release step must not exit');
});

const py = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);
test('deploy.py run_release is non-fatal in practice (imports deploy.py, no network): missing node, nonzero exit, timeout all return False', { skip: py ? false : 'python not available' }, () => {
  const code = [
    'import sys, json, subprocess, types',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'scripts'))})`,
    'import deploy',
    'res = {}',
    'real = subprocess.run',
    'def boom_missing(*a, **k): raise FileNotFoundError("node")',
    'def boom_timeout(*a, **k): raise subprocess.TimeoutExpired("node", 60)',
    'def nonzero(*a, **k): return types.SimpleNamespace(returncode=1, stdout="", stderr="REFUSED: nope")',
    'def okay(*a, **k): return types.SimpleNamespace(returncode=0, stdout="tagged v1", stderr="")',
    'for name, fn in [("missing", boom_missing), ("timeout", boom_timeout), ("nonzero", nonzero), ("ok", okay)]:',
    '    deploy.subprocess.run = fn',
    '    res[name] = deploy.run_release("a" * 40)',
    'deploy.subprocess.run = real',
    'print(json.dumps(res))',
  ].join('\n');
  const r = spawnSync(py, ['-I', '-'], { input: code, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const last = r.stdout.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(last), { missing: false, timeout: false, nonzero: false, ok: true });
  assert.match(r.stdout, /WARNING: release step skipped/);
  assert.match(r.stdout, /WARNING: release step timed out/);
  assert.match(r.stdout, /WARNING: release step exited 1/);
});
