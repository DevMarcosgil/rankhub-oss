// Custom Code step (GHL-564): JavaScript the owner writes, run on a contact's data, returning values later steps read.
//
// It runs in a separate Node process started with the permission model and nothing allowed: no file reads, no file
// writes, no child processes, no workers, no native addons, an empty environment, a heap cap and a hard time limit. Inside
// that process the code runs in a fresh vm context that holds only the inputs it was given (no require, no process).
// Network egress is the one thing the permission model does not close, so the step stays OFF until an operator sets
// CRM_WORKFLOW_CODE_ENABLED=1, and only an owner or admin can write the code. Python is not offered.
import { spawn } from 'node:child_process';

export const CODE_MAX_CHARS = 4000;
export const OUTPUT_MAX_BYTES = 20000;
export const TIME_LIMIT_MS = 2000;

const RUNNER = `
const vm = require('node:vm');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; if (buf.length > 200000) process.exit(3); });
process.stdin.on('end', () => {
  let req;
  try { req = JSON.parse(buf); } catch { process.stdout.write(JSON.stringify({ error: 'The code input was not valid.' })); return; }
  // The inputs cross as text and are parsed inside the sandbox, so no object from this realm is ever visible to the code.
  const box = vm.createContext({ __in: JSON.stringify({ inputs: req.inputs, contact: req.contact, vars: req.vars, trigger: req.trigger }) });
  vm.runInContext('var inputs, contact, vars, trigger; (function () { var d = JSON.parse(__in); inputs = d.inputs; contact = d.contact; vars = d.vars; trigger = d.trigger; })(); delete globalThis.__in;', box);
  try {
    const script = new vm.Script('(function () {\\n"use strict";\\n' + req.code + '\\n})()', { filename: 'workflow-code' });
    const value = script.runInContext(box, { timeout: req.timeout });
    const text = JSON.stringify(value === undefined ? null : value);
    if (text !== undefined && Buffer.byteLength(text) > req.max) { process.stdout.write(JSON.stringify({ error: 'The code returned more than 20 KB.' })); return; }
    process.stdout.write(JSON.stringify({ ok: true, value: text === undefined ? null : JSON.parse(text) }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: String((e && e.message) || e).slice(0, 300) }));
  }
});
`;

// Returns { ok: true, value } or { ok: false, error }. Never throws for the user's own mistakes.
export function runUserCode({ code, inputs = {}, contact = null, vars = {}, trigger = {} }, { timeoutMs = TIME_LIMIT_MS, node = process.execPath } = {}) {
  return new Promise((resolve) => {
    const src = String(code ?? '');
    if (!src.trim()) return resolve({ ok: false, error: 'There is no code to run.' });
    if (src.length > CODE_MAX_CHARS) return resolve({ ok: false, error: `Code is limited to ${CODE_MAX_CHARS} characters.` });
    let child;
    try {
      child = spawn(node, ['--permission', '--max-old-space-size=64', '--disallow-code-generation-from-strings', '-e', RUNNER], { env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) { return resolve({ ok: false, error: `Custom code could not start: ${String(e.message).slice(0, 120)}` }); }
    let out = ''; let err = ''; let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } finish({ ok: false, error: 'The code took too long and was stopped.' }); }, timeoutMs + 1500);
    child.stdout.on('data', (d) => { out += d; if (out.length > OUTPUT_MAX_BYTES * 2) { try { child.kill('SIGKILL'); } catch { /* gone */ } finish({ ok: false, error: 'The code returned too much.' }); } });
    child.stderr.on('data', (d) => { err += d; if (err.length > 4000) err = err.slice(0, 4000); });
    child.on('error', (e) => finish({ ok: false, error: `Custom code could not start: ${String(e.message).slice(0, 120)}` }));
    child.on('close', (codeNum) => {
      if (done) return;
      let r; try { r = JSON.parse(out); } catch { r = null; }
      if (r?.ok) return finish({ ok: true, value: r.value });
      if (r?.error) return finish({ ok: false, error: r.error });
      finish({ ok: false, error: /permission|bad option|unknown option/i.test(err) ? 'This server cannot start the sandbox (it needs Node 24 or newer).' : `The code stopped without an answer${codeNum ? ` (exit ${codeNum})` : ''}.` });
    });
    child.stdin.on('error', () => { /* the child may exit before reading */ });
    child.stdin.end(JSON.stringify({ code: src, inputs, contact, vars, trigger, timeout: timeoutMs, max: OUTPUT_MAX_BYTES }));
  });
}

// "name=value" lines, one per input. Names are letters, digits and underscores. Values are whatever the merge fields made.
export function parseInputs(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/).slice(0, 30)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]{0,39})\s*=\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().slice(0, 1000);
  }
  return out;
}
