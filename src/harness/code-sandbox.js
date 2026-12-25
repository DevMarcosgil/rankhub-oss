// Harness Wave 8b — the code-tool sandbox runner: the ONLY place custom-tool
// JavaScript executes. It follows the one proven in-tree shape
// (src/crm/workflow-code.js: a separate Node process under the permission
// model, a fresh node:vm context holding only its inputs) and closes the hole
// that module's own header admits — network egress — by construction rather
// than by policy:
//
//   - The child process is spawned with an EMPTY environment, the Node
//     permission model with nothing allowed (no fs reads/writes, no child
//     processes, no workers, no native addons), a heap cap, and string code
//     generation disallowed at the process level.
//   - Inside the child, the tenant code runs in a vm context created with
//     codeGeneration { strings: false, wasm: false }. The context holds ONLY
//     JSON-parsed data (input, secrets — parsed from text inside the context,
//     so no host-realm object ever crosses) plus an in-context log() function.
//     There is no require, no process, no Buffer, no fetch, no timers — the
//     context's globals are the JS intrinsics and nothing else. Because no
//     host function or object is ever handed in, the classic vm escape
//     (fn.constructor → host Function) has nothing to grab: every constructor
//     chain the code can reach ends at the CONTEXT realm's Function, which
//     the codeGeneration policy refuses.
//   - require is NOT provided at all in v1: the module allowlist is EMPTY.
//     (node:crypto was considered and rejected for v1 — any host-realm
//     function handed into the context is an escape surface via its
//     .constructor. Pure computation needs only the language intrinsics.)
//   - The host enforces the deadline twice: the vm sync timeout inside the
//     child, and a SIGKILL from the parent at timeout + grace — an async
//     microtask spin that never yields to the vm timeout still dies.
//   - Output is capped in the child (the return value is size-checked before
//     it is written) and again in the parent (stdout cap → kill).
//
// What this does NOT protect against (stated honestly): it is a process-level
// sandbox on a shared host, not a VM or container — a Node/vm zero-day or a
// kernel exploit is out of scope (Decision 3: pooled sandboxed workers now,
// container-per-workspace is the stated target). It also cannot stop code
// from returning wrong answers — governance (tiers, budgets, the work log)
// is what bounds a bad-but-contained tool, exactly like endpoint kind.
import { spawn } from 'node:child_process';

export const CODE_MAX_CHARS = 20000;
export const CODE_OUTPUT_MAX_BYTES = 64 * 1024;
export const CODE_LOG_MAX_CHARS = 8192;
export const CODE_LOG_MAX_LINES = 50;
export const CODE_MEMORY_MB = 64;
export const CODE_DEFAULT_TIMEOUT_MS = 10000;

const RUNNER = `
const vm = require('node:vm');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; if (buf.length > 400000) process.exit(3); });
process.stdin.on('end', async () => {
  let req;
  try { req = JSON.parse(buf); } catch { process.stdout.write(JSON.stringify({ ok: false, code: 'code_error', error: 'The code input was not valid.' })); return; }
  // The inputs cross as text and are parsed INSIDE the context, so no object
  // from the host realm is ever visible to the code.
  const box = vm.createContext({ __in: JSON.stringify({ input: req.input, secrets: req.secrets }) }, { codeGeneration: { strings: false, wasm: false } });
  try {
    vm.runInContext(
      'var input, secrets; var __logs = [];' +
      '(function () { var d = JSON.parse(__in); input = d.input; secrets = d.secrets; })();' +
      'function log() { try { if (__logs.length < ${CODE_LOG_MAX_LINES}) __logs.push(Array.prototype.map.call(arguments, function (a) { try { return typeof a === "string" ? a : JSON.stringify(a); } catch (e) { return String(a); } }).join(" ")); } catch (e) {} }' +
      'delete globalThis.__in;',
      box);
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, code: 'code_error', error: String((e && e.message) || e).slice(0, 300) }));
    return;
  }
  const logsOut = () => { try { return JSON.parse(vm.runInContext('JSON.stringify(__logs)', box) || '[]'); } catch { return []; } };
  try {
    const script = new vm.Script('(async function () {\\n"use strict";\\n' + req.code + '\\n})()', { filename: 'custom-code' });
    let value = script.runInContext(box, { timeout: req.timeout });
    if (value && typeof value.then === 'function') value = await value;
    const logs = logsOut();
    let text;
    try { text = JSON.stringify(value === undefined ? null : value); } catch { process.stdout.write(JSON.stringify({ ok: false, code: 'code_error', error: 'The code returned a value that is not JSON-serializable.', logs })); return; }
    if (text !== undefined && Buffer.byteLength(text) > req.max) { process.stdout.write(JSON.stringify({ ok: false, code: 'code_output_too_large', error: 'The code returned more than the output cap allows.', logs })); return; }
    process.stdout.write(JSON.stringify({ ok: true, value: text === undefined ? null : JSON.parse(text), logs }));
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    process.stdout.write(JSON.stringify({ ok: false, code: /timed out/i.test(msg) ? 'code_timeout' : 'code_error', error: msg, logs: logsOut() }));
  }
});
`;

// Run one code body in the sandbox. Returns
//   { ok: true, value, logs, duration_ms } | { ok: false, code, error, logs, duration_ms }
// and never throws for the code's own behaviour.
export function runSandboxedCode({ code, input = {}, secrets = {}, timeoutMs = CODE_DEFAULT_TIMEOUT_MS } = {}, { node = process.execPath } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const done = (r) => resolve({ ...r, logs: Array.isArray(r.logs) ? r.logs : [], duration_ms: Date.now() - t0 });
    const src = String(code ?? '');
    if (!src.trim()) return done({ ok: false, code: 'code_error', error: 'There is no code to run.' });
    if (src.length > CODE_MAX_CHARS) return done({ ok: false, code: 'code_too_large', error: `Code is limited to ${CODE_MAX_CHARS} characters.` });
    const timeout = Math.max(10, Math.min(30000, Number(timeoutMs) || CODE_DEFAULT_TIMEOUT_MS));
    let child;
    try {
      child = spawn(node, ['--permission', `--max-old-space-size=${CODE_MEMORY_MB}`, '--disallow-code-generation-from-strings', '-e', RUNNER], { env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { return done({ ok: false, code: 'sandbox_unavailable', error: `Custom code could not start: ${String(e.message).slice(0, 120)}` }); }
    let out = ''; let err = ''; let finished = false;
    const finish = (r) => { if (finished) return; finished = true; clearTimeout(timer); done(r); };
    // The host deadline: the vm timeout bounds synchronous work; this kill
    // bounds everything else (async spins, a wedged child). It is the promise
    // the caller is owed, not the child's.
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } finish({ ok: false, code: 'code_timeout', error: `The code did not finish within ${timeout}ms and was stopped.` }); }, timeout + 1500);
    child.stdout.on('data', (d) => { out += d; if (out.length > CODE_OUTPUT_MAX_BYTES * 2) { try { child.kill('SIGKILL'); } catch { /* gone */ } finish({ ok: false, code: 'code_output_too_large', error: 'The code returned more than the output cap allows.' }); } });
    child.stderr.on('data', (d) => { err += d; if (err.length > 4000) err = err.slice(0, 4000); });
    child.on('error', (e) => finish({ ok: false, code: 'sandbox_unavailable', error: `Custom code could not start: ${String(e.message).slice(0, 120)}` }));
    child.on('close', (codeNum) => {
      if (finished) return;
      let r; try { r = JSON.parse(out); } catch { r = null; }
      if (r?.ok) return finish({ ok: true, value: r.value, logs: r.logs });
      if (r?.error) return finish({ ok: false, code: r.code || 'code_error', error: r.error, logs: r.logs });
      finish({ ok: false, code: 'code_error', error: /permission|bad option|unknown option/i.test(err) ? 'This server cannot start the sandbox (it needs Node 24 or newer).' : `The code stopped without an answer${codeNum ? ` (exit ${codeNum})` : ''}.` });
    });
    child.stdin.on('error', () => { /* the child may exit before reading */ });
    child.stdin.end(JSON.stringify({ code: src, input: input ?? {}, secrets: secrets ?? {}, timeout, max: CODE_OUTPUT_MAX_BYTES }));
  });
}
