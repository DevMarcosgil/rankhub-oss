// scripts/quiet.mjs - run a command, keep the full log on disk, print only the digest.
// Usage: node scripts/quiet.mjs -- <command> [args...]   (the PreToolUse hook in .claude/hooks routes plain test runs here)
// Arguments are passed through as-is (no shell), so quoted arguments with spaces survive.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest } from './quiet/digest.mjs';

function resolve([cmd, ...args]) {
  if (cmd === 'node') return { file: process.execPath, args };
  if ((cmd === 'npm' || cmd === 'npx') && process.platform === 'win32') {
    // npm is a .cmd shim on Windows, which cannot run without a shell; call its JS entry point instead.
    const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${cmd}-cli.js`);
    if (existsSync(cli)) return { file: process.execPath, args: [cli, ...args] };
  }
  return { file: cmd, args };
}

const argv = process.argv.slice(process.argv.indexOf('--') + 1);
const { file, args } = resolve(argv);
const r = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: process.env });
const full = `${r.stdout || ''}${r.stderr || ''}`;
mkdirSync('.claude/logs', { recursive: true });
const log = `.claude/logs/${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
writeFileSync(log, full);
const why = r.error ? ` error ${r.error.code || r.error.message}` : r.signal ? ` signal ${r.signal}` : '';
console.log(digest(full));
console.log(`[full output: ${log} (${full.length} chars); exit ${r.status}${why}]`);
process.exit(r.status ?? 1);
