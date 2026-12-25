#!/usr/bin/env node
// release: record a deploy as a calendar version. Tags the DEPLOYED commit (annotated tag vYYYY.MM.DD[.n]),
// moves the hand-written CHANGELOG [Unreleased] bullets into a dated section, adds the VERSIONS.md row.
// Zero dependencies: node built-ins + git (argument arrays only, no shell).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELP = `release - record a deploy as a calendar version and tag the deployed commit

Usage: npm run release -- [--sha <commit>] [--date YYYY-MM-DD] [--no-push] [--dry-run] [--repo <path>] [--help]

  --sha <commit>   the deployed commit (default: origin/main HEAD). Must be reachable from origin/main,
                   otherwise the release is refused.
  --date <date>    version date (default: the commit's author date, UTC). Version is vYYYY.MM.DD; when that
                   tag exists the next free suffix is used (vYYYY.MM.DD.2, .3, ...).
  --no-push        create everything locally, push nothing.
  --dry-run        print what would happen; write, tag and push nothing.
  --repo <path>    repository (default: current directory).

What it does:
  1. CHANGELOG.md: the bullets under "## [Unreleased]" move into a new "## [version] - date" section directly
     below it (an existing section with the same heading receives them instead); [Unreleased] is reset to
     "- Nothing yet.". With no bullets the section says "- No hand-written entries; see the commit list.".
  2. docs/project/VERSIONS.md: a row at the top of the table (an existing row for the same version is replaced);
     docs/project/live.json is set to this commit.
  3. Commit "release vX" of exactly those files on the CURRENT branch, only when that branch is not main/master
     (RELEASE_TRAILERS=claude adds the Co-Authored-By trailer). On main: the files are written, nothing is committed.
     On a detached HEAD (the deploy checkout): NOTHING is written, so "git status --short" stays empty and the next
     "git pull --ff-only" is not blocked; the changelog section and VERSIONS row go into the tag message and the
     report instead. A branch is never pushed.
  4. ANNOTATED tag v<version> on the deployed commit (not on the changelog commit); pushes only
     "git push origin refs/tags/<tag>" - never a branch, never main, never forced. Refuses when the tag already
     exists on the remote (git fetch origin --tags, then rerun).
Idempotent: a commit that already carries a v* tag prints "already released as vX" and exits 0.
Exit codes: 0 ok / already released | 1 refused or failed.
`;

function parseArgs(argv) {
  const o = { sha: null, date: null, push: true, dry: false, repo: process.cwd(), help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--sha') o.sha = val();
    else if (a === '--date') o.date = val();
    else if (a === '--repo') o.repo = val();
    else if (a === '--no-push') o.push = false;
    else if (a === '--dry-run') o.dry = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (o.date && !/^\d{4}-\d\d-\d\d$/.test(o.date)) throw new Error('--date must be YYYY-MM-DD');
  return o;
}

const redact = (s) => String(s ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1***@');
const PLACEHOLDER = '- Nothing yet.';
const OLD_PLACEHOLDERS = new Set([PLACEHOLDER, '- Nothing merged to `main` yet beyond the latest version below.']);
const EMPTY_NOTE = '- No hand-written entries; see the commit list.';

export class Refusal extends Error {}

// ---- pure text transforms (exported for tests) -------------------------------------------------------------------
export function applyChangelog(text, version, date) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const u = lines.findIndex((l) => l.trim().toLowerCase().startsWith('## [unreleased]'));
  if (u < 0) throw new Refusal('CHANGELOG.md has no "## [Unreleased]" heading');
  let end = lines.findIndex((l, i) => i > u && l.startsWith('## ['));
  if (end < 0) end = lines.length;
  const body = lines.slice(u + 1, end);
  const bullets = body.filter((l) => l.trim() && !OLD_PLACEHOLDERS.has(l.trim()));
  const heading = `## [${version}] - ${date}`;
  const sectionBody = bullets.length ? bullets : [EMPTY_NOTE];
  const existing = lines.findIndex((l, i) => i >= end && l.startsWith(`## [${version}]`));
  let out;
  if (existing >= 0) {
    // the same version already has a section (generated): the bullets go at its top
    out = [...lines.slice(0, u + 1), '', PLACEHOLDER, '', ...lines.slice(end, existing + 1), '', ...(bullets.length ? bullets : []), ...lines.slice(existing + 1)];
  } else {
    out = [...lines.slice(0, u + 1), '', PLACEHOLDER, '', heading, '', ...sectionBody, '', ...lines.slice(end)];
  }
  // collapse accidental triple blank lines
  const squeezed = [];
  for (const l of out) { if (!l.trim() && squeezed.length >= 2 && !squeezed[squeezed.length - 1].trim() && !squeezed[squeezed.length - 2].trim()) continue; squeezed.push(l); }
  return { text: squeezed.join(nl), moved: bullets.length, section: [heading, '', ...sectionBody].join('\n') };
}

export function applyVersions(text, row, version) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const sep = lines.findIndex((l) => /^\|\s*-{3,}/.test(l));
  if (sep < 0) throw new Refusal('VERSIONS.md has no table separator row');
  const clearLive = (l) => (l.startsWith('|') ? l.replace(/LIVE \(centraltree\.pro\/healthz\)/, '') : l);
  const rest = lines.slice(sep + 1).map(clearLive).filter((l) => !(l.startsWith(`| ${version} |`)));
  return [...lines.slice(0, sep + 1), row, ...rest].join(nl);
}

// ---- git plumbing -------------------------------------------------------------------------------------------------
function makeGit(repo) {
  return (args, { env, allowFail = false } = {}) => {
    try {
      return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
    } catch (e) {
      if (allowFail) return null;
      const err = new Error(redact(`git ${args.join(' ')} failed: ${e.stderr || e.message}`));
      throw err;
    }
  };
}

export function release(o, log = console.log) {
  const git0 = makeGit(path.resolve(o.repo));
  const top = git0(['rev-parse', '--show-toplevel']).trim();
  const git = makeGit(top);

  // best effort: learn about newer commits on main (a deploy may be ahead of our last fetch)
  if (!o.dry && git(['remote', 'get-url', 'origin'], { allowFail: true })) git(['fetch', '-q', 'origin', 'main'], { allowFail: true });

  const mainHead = git(['rev-parse', '--verify', '-q', 'origin/main^{commit}'], { allowFail: true });
  if (!mainHead) throw new Refusal('origin/main not found (git fetch origin first)');
  const sha = (git(['rev-parse', '--verify', '-q', `${o.sha || 'origin/main'}^{commit}`], { allowFail: true }) || '').trim();
  if (!sha) throw new Refusal(`cannot resolve commit "${o.sha}"`);
  if (git(['merge-base', '--is-ancestor', sha, 'origin/main'], { allowFail: true }) === null) {
    throw new Refusal(`REFUSED: ${sha.slice(0, 10)} is not reachable from origin/main. Only commits on main are released.`);
  }
  const short = sha.slice(0, 7);

  // already released? (local tags, then remote tags)
  const local = (git(['tag', '--points-at', sha, '-l', 'v*']) || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (local.length) { log(`already released as ${local[0]}`); return { already: local[0] }; }
  const hasOrigin = !!git(['remote', 'get-url', 'origin'], { allowFail: true });
  let remoteTags = '';
  if (hasOrigin) remoteTags = git(['ls-remote', '--tags', 'origin', 'v*'], { allowFail: true }) || '';
  for (const l of remoteTags.split('\n').filter(Boolean)) {
    const [id, ref] = l.split(/\s+/);
    const m = /^refs\/tags\/(v[^^]+)(\^\{\})?$/.exec(ref || '');
    if (m && id === sha) { log(`already released as ${m[1]}`); return { already: m[1] }; }
  }

  // version
  let date = o.date;
  if (!date) {
    const at = Number.parseInt(git(['log', '-1', '--format=%at', sha]).trim(), 10);
    date = new Date(at * 1000).toISOString().slice(0, 10);
  }
  const base = date.replace(/-/g, '.');
  const taken = new Set((git(['tag', '-l', 'v*']) || '').split('\n').map((s) => s.trim()).filter(Boolean));
  let version = base; let n = 1;
  while (taken.has(`v${version}`)) { n += 1; version = `${base}.${n}`; }
  const tag = `v${version}`;
  if (hasOrigin && o.push && new RegExp(`\\srefs/tags/${tag.replace(/\./g, '\\.')}(\\^\\{\\})?$`, 'm').test(remoteTags)) {
    throw new Refusal(`REFUSED: tag ${tag} already exists on the remote (for another commit). Run "git fetch origin --tags" and rerun.`);
  }

  const migCount = (git(['ls-tree', '-r', '--name-only', sha, '--', 'migrations']) || '').split('\n').filter(Boolean).length;
  const branch = (git(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }) || '').trim();
  const onMain = branch === 'main' || branch === 'master';
  const canCommit = !!branch && !onMain;
  const detached = !branch;

  const clPath = path.join(top, 'CHANGELOG.md');
  const vPath = path.join(top, 'docs', 'project', 'VERSIONS.md');
  const livePath = path.join(top, 'docs', 'project', 'live.json');
  const write = [];
  let moved = 0;
  let section = '';
  const row = `| ${version} | ${date} | \`${short}\` | ${migCount} | LIVE (ops.example.com/healthz) |`;
  let haveRow = false;
  if (fs.existsSync(clPath)) {
    const r = applyChangelog(fs.readFileSync(clPath, 'utf8'), version, date);
    moved = r.moved; section = r.section; write.push([clPath, r.text]);
  } else log('WARNING: CHANGELOG.md not found; skipping it');
  if (fs.existsSync(vPath)) {
    haveRow = true;
    write.push([vPath, applyVersions(fs.readFileSync(vPath, 'utf8'), row, version)]);
  } else log('WARNING: docs/project/VERSIONS.md not found; skipping it');
  write.push([livePath, `${JSON.stringify({ sha: short, migrations: migCount })}\n`]);

  const summary = `${tag} -> ${short} (${date}, ${migCount} migrations, ${moved} changelog line(s) moved)`;
  if (o.dry) {
    log(`DRY RUN: would release ${summary}`);
    if (detached) log('  on a detached HEAD: would write nothing (section + VERSIONS row go into the tag message)');
    else log(`  would write: ${write.map(([p]) => path.relative(top, p)).join(', ')}`);
    if (canCommit) log(`  would commit "release ${tag}" on ${branch} (branch not pushed)`);
    else if (onMain) log(`  on ${branch}: files written, nothing committed`);
    log(`  would create annotated tag ${tag} on ${short}${o.push && hasOrigin ? ` and push refs/tags/${tag}` : ' (not pushed)'}`);
    return { dry: true, tag, sha };
  }

  // A detached HEAD is the deploy checkout: it is never committed to, so writing the files there only leaves
  // tracked files modified and blocks the next "git pull --ff-only". Write nothing; report instead.
  if (!detached) for (const [p, content] of write) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); }
  const idEnv = {};
  if (!(git(['config', 'user.name'], { allowFail: true }) || '').trim()) { idEnv.GIT_AUTHOR_NAME = 'release'; idEnv.GIT_COMMITTER_NAME = 'release'; }
  if (!(git(['config', 'user.email'], { allowFail: true }) || '').trim()) { idEnv.GIT_AUTHOR_EMAIL = 'release@localhost'; idEnv.GIT_COMMITTER_EMAIL = 'release@localhost'; }

  let committed = null;
  if (canCommit) {
    const rels = write.map(([p]) => path.relative(top, p).split(path.sep).join('/'));
    git(['add', '--', ...rels]);
    const msgs = [`release ${tag}`];
    if ((process.env.RELEASE_TRAILERS || '').toLowerCase() === 'claude') {
      let tr = 'Co-Authored-By: Claude <noreply@anthropic.com>';
      if (process.env.CLAUDE_SESSION_URL) tr += `\nClaude-Session: ${process.env.CLAUDE_SESSION_URL}`;
      msgs.push(tr);
    }
    git(['commit', '-q', ...msgs.flatMap((m) => ['-m', m]), '--', ...rels], { env: idEnv });
    committed = git(['rev-parse', 'HEAD']).trim();
    log(`committed "release ${tag}" on ${branch} (${committed.slice(0, 7)}); branch NOT pushed`);
  } else if (onMain) {
    log(`on ${branch}: CHANGELOG.md / VERSIONS.md / live.json written, nothing committed, no branch pushed`);
  } else {
    log('on a detached HEAD: nothing written (CHANGELOG.md / VERSIONS.md / live.json untouched), nothing committed, no branch pushed');
    if (section) log(`changelog section (record it on a branch):\n${section}`);
    if (haveRow) log(`VERSIONS row:\n${row}`);
  }

  const tagMsgs = [`Release ${tag} (${date})`, `Deployed commit ${sha}`];
  if (detached) { if (section) tagMsgs.push(section); if (haveRow) tagMsgs.push(row); }
  // --cleanup=whitespace keeps the "## [version]" heading (the default cleanup strips lines starting with #)
  git(['tag', '-a', '--cleanup=whitespace', tag, ...tagMsgs.flatMap((m) => ['-m', m]), sha], { env: idEnv });
  log(`tagged ${tag} on ${short} (annotated)`);
  if (!o.push) log('NOT PUSHED (--no-push)');
  else if (!hasOrigin) log('WARNING: no origin remote; tag not pushed');
  else {
    git(['push', 'origin', `refs/tags/${tag}`]);
    log(`pushed refs/tags/${tag}`);
  }
  return { tag, sha, committed, version };
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error('Try --help'); process.exit(1); }
  if (o.help) { process.stdout.write(HELP); return; }
  try { release(o); } catch (e) {
    console.error(e instanceof Refusal ? e.message : `release failed: ${redact(e.message)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
