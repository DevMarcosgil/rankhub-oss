#!/usr/bin/env node
// checkpoint: snapshot the working tree (committed state + uncommitted + untracked, but not git-ignored)
// into a backup commit on refs/heads/wip/<branch>, push ONLY that ref, and write docs/project/HANDOFF.md.
// Zero dependencies: node built-ins + git. Run through child_process.execFileSync with argument arrays
// (no shell, no string interpolation).
//
// The working branch ref, HEAD, the real index and every working file are left untouched. The snapshot is
// built in a temporary index file (GIT_INDEX_FILE) that is deleted afterwards.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HELP = `checkpoint - back up the working tree (incl. uncommitted + untracked files) to refs/heads/wip/<branch>

Usage: npm run checkpoint -- [--agent <name>] [--next "<step>"] [--no-push] [--repo <path>] [--help]

  --agent <name>   who is stopping (claude, cursor, codex, human...). Default "unknown".
                   With --agent claude the backup commit carries Co-Authored-By (and Claude-Session when
                   the CLAUDE_SESSION_URL env var is set).
  --next "<step>"  the next concrete step, written to docs/project/HANDOFF.md. Default "(not stated)".
  --no-push        create the local wip ref only; prints "NOT PUSHED (--no-push)", exit 0.
  --repo <path>    repository to snapshot (default: current directory).
  --help           this text.

What it does:
  1. builds a tree from HEAD + every uncommitted/untracked, non-ignored file using a temporary index
     (read-tree HEAD, add -A, write-tree, commit-tree with parent HEAD);
  2. points refs/heads/wip/<branch> at that commit (detached HEAD: wip/detached-<short sha>);
  3. pushes ONLY that ref:  git push origin +refs/heads/wip/<branch>:refs/heads/wip/<branch>
     wip/* refs are a backup owned by this tool: they are overwritten (forced) on purpose, are never
     merged, and are never a source for a PR. Nothing else is ever pushed;
  4. overwrites docs/project/HANDOFF.md (written AFTER the snapshot, so it is not part of the snapshot).

Your branch, HEAD, index and files are not changed by the snapshot.
Exit codes: 0 ok (or --no-push) | 3 a push was requested and failed (the local snapshot still exists;
a loud WARNING is printed) | 1 other error.
`;

function parseArgs(argv) {
  const o = { agent: 'unknown', next: '(not stated)', push: true, repo: process.cwd(), help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--agent') o.agent = val();
    else if (a === '--next') o.next = val();
    else if (a === '--repo') o.repo = val();
    else if (a === '--no-push') o.push = false;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

// Remove credentials from anything we might print (user:token@host in URLs).
const redact = (s) => String(s ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@');

function makeGit(repo) {
  return (args, { env, allowFail = false, input } = {}) => {
    try {
      return execFileSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        env: env ? { ...process.env, ...env } : process.env,
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 1 << 28,
      });
    } catch (e) {
      if (allowFail) return null;
      e.message = redact(`git ${args.join(' ')} failed: ${e.stderr || e.message}`);
      throw e;
    }
  };
}

export function sanitizeBranch(name) {
  let s = String(name).replace(/[^A-Za-z0-9._/-]+/g, '-');
  s = s.replace(/\.{2,}/g, '.').replace(/\/{2,}/g, '/').replace(/\.lock(\/|$)/g, '-lock$1');
  s = s.split('/').map((p) => p.replace(/^[.-]+/, '').replace(/\.+$/, '')).filter(Boolean).join('/');
  return s || 'unnamed';
}

export function checkpoint(opts) {
  const git0 = makeGit(path.resolve(opts.repo));
  const top = git0(['rev-parse', '--show-toplevel']).trim();
  const git = makeGit(top);
  const gitDir = path.resolve(top, git(['rev-parse', '--git-dir']).trim());

  const headRaw = git(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
  const head = headRaw ? headRaw.trim() : null; // null = unborn
  const sym = git(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  const branchName = sym ? sym.trim() : null;
  const label = branchName ?? `detached-${head ? head.slice(0, 7) : 'unborn'}`;
  const safe = branchName ? sanitizeBranch(branchName) : label;
  const wipRef = `refs/heads/wip/${safe}`;
  if (git(['check-ref-format', wipRef], { allowFail: true }) === null) throw new Error(`cannot build a valid ref from "${label}"`);

  // porcelain status BEFORE anything is written (HANDOFF.md is written last)
  const status = git(['status', '--porcelain=v1', '-uall']).split('\n').filter(Boolean);

  const idx = path.join(gitDir, `checkpoint-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: idx };
  let tree;
  try {
    if (head) git(['read-tree', head], { env });
    git(['add', '-A'], { env });
    tree = git(['write-tree'], { env }).trim();
  } finally {
    try { fs.rmSync(idx, { force: true }); } catch { /* best effort */ }
  }

  const now = new Date();
  const utc = now.toISOString().replace(/\.\d+Z$/, 'Z');
  const msgs = [`checkpoint ${utc} agent=${opts.agent} branch=${label}`,
    'Backup snapshot of the working tree (committed + uncommitted + untracked, not ignored). Owned by `npm run checkpoint`; never merge this ref.'];
  if (String(opts.agent).toLowerCase() === 'claude') {
    let tr = 'Co-Authored-By: Claude <noreply@anthropic.com>';
    if (process.env.CLAUDE_SESSION_URL) tr += `\nClaude-Session: ${process.env.CLAUDE_SESSION_URL}`;
    msgs.push(tr);
  }
  const cenv = {};
  const nm = (git(['config', 'user.name'], { allowFail: true }) || '').trim();
  const em = (git(['config', 'user.email'], { allowFail: true }) || '').trim();
  if (!nm) { cenv.GIT_AUTHOR_NAME = 'checkpoint'; cenv.GIT_COMMITTER_NAME = 'checkpoint'; }
  if (!em) { cenv.GIT_AUTHOR_EMAIL = 'checkpoint@localhost'; cenv.GIT_COMMITTER_EMAIL = 'checkpoint@localhost'; }
  const cargs = ['commit-tree', tree];
  if (head) cargs.push('-p', head);
  for (const m of msgs) cargs.push('-m', m);
  const wip = git(cargs, { env: cenv }).trim();
  git(['update-ref', wipRef, wip]);

  // push ONLY the wip ref
  let pushState = 'NOT PUSHED (--no-push)';
  let pushFailed = false;
  if (opts.push) {
    const remote = git(['remote', 'get-url', 'origin'], { allowFail: true });
    if (!remote) {
      pushFailed = true;
      pushState = 'PUSH FAILED: no remote named origin';
    } else {
      try {
        git(['push', 'origin', `+${wipRef}:${wipRef}`]);
        pushState = `pushed ${wipRef} to origin`;
      } catch (e) {
        pushFailed = true;
        pushState = `PUSH FAILED: ${redact(e.stderr || e.message).trim().split('\n').slice(-3).join(' | ')}`;
      }
    }
  }

  const last5 = head ? git(['log', '-5', '--format=%h  %an  %s']).split('\n').filter(Boolean) : [];
  const wipBranch = wipRef.replace('refs/heads/', '');
  const resumeName = `${safe.replace(/\//g, '-')}-resume`;
  const md = [
    '# HANDOFF',
    '',
    '<!-- Written by `npm run checkpoint` AFTER the snapshot, so this file is NOT part of the wip snapshot content. Overwritten on every run. Commit it yourself if you want it kept. -->',
    '',
    `- Time (UTC): ${utc}`,
    `- Agent: ${opts.agent}`,
    `- Branch: ${label}`,
    `- HEAD: ${head ?? '(unborn: no commits yet)'}`,
    `- Backup commit (${wipBranch}): ${wip}`,
    `- Push: ${pushState}`,
    `- Next step: ${opts.next}`,
    '',
    '## Uncommitted / untracked files (git status --porcelain)',
    '',
    ...(status.length ? ['```', ...status, '```'] : ['(working tree clean)']),
    '',
    '## Last 5 commits',
    '',
    ...(last5.length ? ['```', ...last5, '```'] : ['(none)']),
    '',
    '## Resume',
    '',
    '```',
    `git fetch origin ${wipBranch}`,
    `git checkout -b ${resumeName} origin/${wipBranch}`,
    '```',
    '',
    `The ${wipBranch} ref is a backup owned by the checkpoint tool: it is overwritten on every checkpoint and is never merged. Resume on a new branch (above), then rebase or cherry-pick onto a fresh origin/main.`,
    '',
  ].join('\n');
  const handoff = path.join(top, 'docs', 'project', 'HANDOFF.md');
  fs.mkdirSync(path.dirname(handoff), { recursive: true });
  fs.writeFileSync(handoff, md);

  return { wip, wipRef, head, branch: label, pushState, pushFailed, handoff, status };
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error('Try --help'); process.exit(1); }
  if (o.help) { process.stdout.write(HELP); return; }
  let r;
  try { r = checkpoint(o); } catch (e) { console.error(`checkpoint failed: ${redact(e.message)}`); process.exit(1); }
  console.log(`checkpoint ${r.wip.slice(0, 10)} on ${r.wipRef} (branch ${r.branch}, ${r.status.length} uncommitted/untracked path(s))`);
  console.log(r.pushState);
  console.log(`handoff: ${r.handoff}`);
  if (r.pushFailed) {
    console.error('');
    console.error('WARNING: the backup was NOT pushed. It exists only in this clone (' + r.wipRef + '). Fix the remote/auth and run checkpoint again before you stop.');
    process.exit(3);
  }
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
