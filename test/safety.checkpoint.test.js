// checkpoint.mjs against temp git repos (no DB, no network). Each test builds its own repos.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpRoot, git, initRepo, write, commitAll, repoWithRemote, runNode, refs, rmrf } from './_safety-helpers.js';

const HANDOFF = 'docs/project/HANDOFF.md';

// every file in the working tree except .git and the HANDOFF file the tool is specified to write
function snapshotFiles(repo) {
  const out = {};
  const walk = (d, rel = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (r !== HANDOFF) out[r] = fs.readFileSync(path.join(d, e.name)).toString('base64');
    }
  };
  walk(repo);
  return out;
}
const withoutHandoff = (s) => s.split('\n').filter((l) => l && !l.endsWith(HANDOFF) && !l.endsWith('docs/')).join('\n');

function seed(root) {
  const { work, bare } = repoWithRemote(root);
  write(work, '.gitignore', '*.log\n');
  write(work, 'a.txt', 'one\n');
  write(work, 'b.txt', 'bee\n');
  commitAll(work, 'first');
  write(work, 'a2.txt', 'second commit\n');
  commitAll(work, 'second');
  git(work, ['push', '-q', 'origin', 'main']);
  // dirty state: modified tracked, staged new, untracked, ignored
  write(work, 'a.txt', 'one\nmodified\n');
  write(work, 'staged.txt', 'staged\n');
  git(work, ['add', 'staged.txt']);
  write(work, 'deep/untracked.txt', 'untracked\n');
  write(work, 'noise.log', 'ignored\n');
  return { work, bare };
}

test('snapshot leaves branch ref, real index, status and every file byte-identical; wip commit holds dirty + untracked files', () => {
  const root = tmpRoot();
  try {
    const { work } = seed(root);
    const before = {
      ref: git(work, ['rev-parse', 'refs/heads/main']),
      head: git(work, ['rev-parse', 'HEAD']),
      lsfiles: git(work, ['ls-files', '-s']),
      status: git(work, ['status', '--porcelain=v1', '-uall']),
      index: fs.readFileSync(path.join(work, '.git', 'index')).toString('base64'),
      files: snapshotFiles(work),
    };
    const r = runNode('checkpoint.mjs', ['--repo', work, '--agent', 'cursor', '--next', 'finish the thing', '--no-push']);
    assert.equal(r.status, 0, r.all);
    assert.match(r.out, /NOT PUSHED \(--no-push\)/);

    assert.equal(git(work, ['rev-parse', 'refs/heads/main']), before.ref, 'branch ref moved');
    assert.equal(git(work, ['rev-parse', 'HEAD']), before.head, 'HEAD moved');
    assert.equal(git(work, ['ls-files', '-s']), before.lsfiles, 'index entries changed');
    assert.equal(fs.readFileSync(path.join(work, '.git', 'index')).toString('base64'), before.index, 'index file bytes changed');
    assert.deepEqual(snapshotFiles(work), before.files, 'working files changed');
    assert.equal(withoutHandoff(git(work, ['status', '--porcelain=v1', '-uall'])), withoutHandoff(before.status));
    // the only new thing in status is the HANDOFF file the tool writes after the snapshot
    assert.match(git(work, ['status', '--porcelain=v1', '-uall']), /\?\? docs\/project\/HANDOFF\.md/);
    assert.deepEqual(fs.readdirSync(path.join(work, '.git')).filter((n) => n.startsWith('checkpoint-index')), [], 'temp index left behind');

    const wip = git(work, ['rev-parse', 'refs/heads/wip/main']).trim();
    assert.notEqual(wip, before.head.trim());
    assert.equal(git(work, ['rev-parse', `${wip}^`]).trim(), before.head.trim(), 'parent must be HEAD');
    assert.equal(git(work, ['rev-list', '--parents', '-n1', wip]).trim().split(' ').length, 2, 'exactly one parent');
    assert.equal(git(work, ['show', `${wip}:a.txt`]), 'one\nmodified\n', 'modified tracked file');
    assert.equal(git(work, ['show', `${wip}:deep/untracked.txt`]), 'untracked\n', 'untracked file');
    assert.equal(git(work, ['show', `${wip}:staged.txt`]), 'staged\n', 'staged file');
    assert.equal(git(work, ['show', `${wip}:b.txt`]), 'bee\n', 'unchanged tracked file');
    assert.equal(git(work, ['cat-file', '-e', `${wip}:noise.log`], { allowFail: true }), null, 'ignored file must not be snapshotted');
    assert.equal(git(work, ['cat-file', '-e', `${wip}:${HANDOFF}`], { allowFail: true }), null, 'HANDOFF is written after the snapshot');
    const msg = git(work, ['log', '-1', '--format=%B', wip]);
    assert.match(msg, /^checkpoint \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ agent=cursor branch=main/);
    assert.doesNotMatch(msg, /Co-Authored-By/);
  } finally { rmrf(root); }
});

test('--no-push creates no remote ref; a push sends ONLY refs/heads/wip/<branch> (force-overwrites its own previous wip)', () => {
  const root = tmpRoot();
  try {
    const { work, bare } = seed(root);
    const remoteBefore = refs(bare);
    const np = runNode('checkpoint.mjs', ['--repo', work, '--no-push']);
    assert.equal(np.status, 0, np.all);
    assert.equal(refs(bare), remoteBefore, '--no-push must not change the remote');

    const p = runNode('checkpoint.mjs', ['--repo', work, '--agent', 'claude', '--next', 'n']);
    assert.equal(p.status, 0, p.all);
    const after = refs(bare).split('\n');
    const added = after.filter((l) => !remoteBefore.split('\n').includes(l));
    assert.equal(added.length, 1, `expected exactly one new/changed remote ref, got: ${added.join(' | ')}`);
    assert.match(added[0], /^refs\/heads\/wip\/main [0-9a-f]{40}$/);
    assert.equal(added[0].split(' ')[1], git(work, ['rev-parse', 'refs/heads/wip/main']).trim());
    // remote main untouched
    assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), git(work, ['rev-parse', 'refs/heads/main']));
    // claude agent gets a trailer
    assert.match(git(work, ['log', '-1', '--format=%B', 'refs/heads/wip/main']), /Co-Authored-By: Claude/);

    // second run overwrites (non fast-forward is fine by design)
    write(work, 'deep/untracked.txt', 'changed again\n');
    const p2 = runNode('checkpoint.mjs', ['--repo', work, '--agent', 'human']);
    assert.equal(p2.status, 0, p2.all);
    assert.equal(git(bare, ['rev-parse', 'refs/heads/wip/main']), git(work, ['rev-parse', 'refs/heads/wip/main']));
    assert.deepEqual(refs(bare).split('\n').map((l) => l.split(' ')[0]).sort(), ['refs/heads/main', 'refs/heads/wip/main']);
  } finally { rmrf(root); }
});

test('failed push: loud WARNING, exit 3, local snapshot still created, no secret printed', () => {
  const root = tmpRoot();
  try {
    const { work } = seed(root);
    git(work, ['remote', 'set-url', 'origin', 'http://user:SUPERSECRETTOKEN@127.0.0.1:1/none.git']);
    const r = runNode('checkpoint.mjs', ['--repo', work, '--next', 'x']);
    assert.equal(r.status, 3, r.all);
    assert.match(r.err, /WARNING: the backup was NOT pushed/);
    assert.doesNotMatch(r.all, /SUPERSECRETTOKEN/);
    assert.ok(git(work, ['rev-parse', '--verify', 'refs/heads/wip/main']).trim());
    assert.doesNotMatch(fs.readFileSync(path.join(work, HANDOFF), 'utf8'), /SUPERSECRETTOKEN/);
    assert.match(fs.readFileSync(path.join(work, HANDOFF), 'utf8'), /PUSH FAILED/);
  } finally { rmrf(root); }
});

test('HANDOFF.md carries time, agent, branch, HEAD, wip sha, dirty files, last commits, next step and resume commands', () => {
  const root = tmpRoot();
  try {
    const { work } = seed(root);
    const r = runNode('checkpoint.mjs', ['--repo', work, '--agent', 'codex', '--next', 'wire the invoice export', '--no-push']);
    assert.equal(r.status, 0, r.all);
    const md = fs.readFileSync(path.join(work, HANDOFF), 'utf8');
    const head = git(work, ['rev-parse', 'HEAD']).trim();
    const wip = git(work, ['rev-parse', 'refs/heads/wip/main']).trim();
    assert.match(md, /- Time \(UTC\): \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/);
    assert.match(md, /- Agent: codex/);
    assert.match(md, /- Branch: main/);
    assert.ok(md.includes(`- HEAD: ${head}`));
    assert.ok(md.includes(wip));
    assert.match(md, /- Next step: wire the invoice export/);
    assert.match(md, /M a\.txt/);
    assert.match(md, /\?\? deep\/untracked\.txt/);
    assert.match(md, /A {2}staged\.txt/);
    assert.doesNotMatch(md, /noise\.log/);
    assert.match(md, /Test Human {2}second/);
    assert.match(md, /Test Human {2}first/);
    assert.match(md, /git fetch origin wip\/main/);
    assert.match(md, /git checkout -b main-resume origin\/wip\/main/);
    assert.match(md, /NOT part of the wip snapshot/);
    // defaults
    const r2 = runNode('checkpoint.mjs', ['--repo', work, '--no-push']);
    assert.equal(r2.status, 0, r2.all);
    const md2 = fs.readFileSync(path.join(work, HANDOFF), 'utf8');
    assert.match(md2, /- Agent: unknown/);
    assert.match(md2, /- Next step: \(not stated\)/);
  } finally { rmrf(root); }
});

test('branch names are sanitised into wip/<branch>', () => {
  const root = tmpRoot();
  try {
    const { work } = seed(root);
    git(work, ['switch', '-q', '-c', 'feature/job#1']);
    const r = runNode('checkpoint.mjs', ['--repo', work, '--no-push']);
    assert.equal(r.status, 0, r.all);
    assert.ok(git(work, ['rev-parse', '--verify', 'refs/heads/wip/feature/job-1']).trim());
    assert.match(fs.readFileSync(path.join(work, HANDOFF), 'utf8'), /git checkout -b feature-job-1-resume origin\/wip\/feature\/job-1/);
  } finally { rmrf(root); }
});

test('detached HEAD snapshots to wip/detached-<short sha>', () => {
  const root = tmpRoot();
  try {
    const { work } = seed(root);
    const head = git(work, ['rev-parse', 'HEAD']).trim();
    git(work, ['checkout', '-q', '--detach']);
    const r = runNode('checkpoint.mjs', ['--repo', work, '--no-push']);
    assert.equal(r.status, 0, r.all);
    const ref = `refs/heads/wip/detached-${head.slice(0, 7)}`;
    const wip = git(work, ['rev-parse', '--verify', ref]).trim();
    assert.equal(git(work, ['rev-parse', `${wip}^`]).trim(), head);
    assert.equal(git(work, ['show', `${wip}:deep/untracked.txt`]), 'untracked\n');
    assert.equal(git(work, ['rev-parse', 'HEAD']).trim(), head, 'HEAD must stay detached at the same commit');
    assert.equal(git(work, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }), null);
  } finally { rmrf(root); }
});

test('unborn HEAD (no commits yet) does not crash and snapshots the files', () => {
  const root = tmpRoot();
  try {
    const work = initRepo(path.join(root, 'fresh'));
    write(work, 'only.txt', 'hello\n');
    const r = runNode('checkpoint.mjs', ['--repo', work, '--no-push']);
    assert.equal(r.status, 0, r.all);
    const wip = git(work, ['rev-parse', '--verify', 'refs/heads/wip/main']).trim();
    assert.equal(git(work, ['show', `${wip}:only.txt`]), 'hello\n');
    assert.equal(git(work, ['rev-list', '--parents', '-n1', wip]).trim(), wip, 'root commit has no parent');
    assert.equal(git(work, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true }), null, 'HEAD must still be unborn');
    assert.match(fs.readFileSync(path.join(work, HANDOFF), 'utf8'), /unborn/);
  } finally { rmrf(root); }
});

test('--help documents the push and exit-code behaviour', () => {
  const r = runNode('checkpoint.mjs', ['--help']);
  assert.equal(r.status, 0);
  assert.match(r.out, /--no-push/);
  assert.match(r.out, /NOT PUSHED \(--no-push\)/);
  assert.match(r.out, /exit 3|3 a push was requested and failed/);
  assert.match(r.out, /wip\/\* refs are a backup/);
});
