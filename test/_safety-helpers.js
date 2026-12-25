// Helpers for test/safety.*.test.js: temp git repos (never on C:, no DB, no network).
// Not a test file (name does not end in .test.js).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH = 'B:/Claude/Work/wave2-scratch/tmp';

export function tmpRoot() {
  // Spec: temp repos live on B:. Fall back to the OS temp dir only where B: does not exist (CI).
  const base = fs.existsSync('B:/') ? SCRATCH : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'safety-'));
}

export function git(repo, args, { env, allowFail = false, input } = {}) {
  try {
    return execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', ...(env || {}) },
    });
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed in ${repo}: ${e.stderr || e.message}`);
  }
}

// A fresh repo with a local identity only (never touches global config).
export function initRepo(dir, { branch = 'main', bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', ...(bare ? ['--bare'] : []), `--initial-branch=${branch}`, dir], { stdio: 'pipe' });
  if (!bare) {
    for (const [k, v] of [['user.name', 'Test Human'], ['user.email', 'human@example.test'], ['core.autocrlf', 'false'],
      ['commit.gpgsign', 'false'], ['core.safecrlf', 'false']]) git(dir, ['config', k, v]);
  }
  return dir;
}

export function write(repo, rel, content) {
  const p = path.join(repo, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

// commit all current changes; returns full sha
export function commitAll(repo, msg, { author, date } = {}) {
  git(repo, ['add', '-A']);
  const env = {};
  if (author) { env.GIT_AUTHOR_NAME = author; env.GIT_COMMITTER_NAME = author; }
  if (date) { env.GIT_AUTHOR_DATE = date; env.GIT_COMMITTER_DATE = date; }
  git(repo, ['commit', '-q', '--allow-empty', '-m', msg], { env });
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

// origin = bare repo; the working repo pushes main to it. Returns { work, bare }.
export function repoWithRemote(root, name = 'work') {
  const bare = initRepo(path.join(root, `${name}-origin.git`), { bare: true });
  const work = initRepo(path.join(root, name));
  git(work, ['remote', 'add', 'origin', bare]);
  return { work, bare };
}

export function runNode(script, args, { cwd, env } = {}) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'safety', script), ...args], {
    cwd: cwd || ROOT, encoding: 'utf8', env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, all: `${r.stdout}\n${r.stderr}` };
}

export function refs(repo) {
  return git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']).trim();
}

export function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
}
