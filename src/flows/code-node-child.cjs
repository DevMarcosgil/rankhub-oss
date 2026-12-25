// Flows Code node sandbox CHILD process. This file is the entry point of
// the separate Node process that src/flows/code-node-runner.js spawns with
// --permission (nothing allowed), an empty environment, a heap cap, and
// string code generation disallowed. It is never imported by the host.
//
// Protocol: one JSON payload on stdin { code, mode, items, nowMs, timeout,
// maxOut, prelude }; exactly one JSON answer on stdout:
//   { ok: true, value, logs } | { ok: false, code, error, logs }
// The payload is re-parsed INSIDE the vm context, so user code only ever
// touches context-realm data — no host-realm object or function crosses.
const vm = require('node:vm');

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  if (buf.length > 12582912) process.exit(3);
});
process.stdin.on('end', async () => {
  const fail = (code, error, logs) => {
    process.stdout.write(JSON.stringify({ ok: false, code, error: String(error).slice(0, 300), logs: logs || [] }));
  };
  let req;
  try { req = JSON.parse(buf); } catch { return fail('code_error', 'The code input was not valid.'); }
  const box = vm.createContext({
    __in: JSON.stringify({ items: req.items, nowMs: req.nowMs })
  }, { codeGeneration: { strings: false, wasm: false } });
  const logsOut = () => {
    try { return JSON.parse(vm.runInContext('JSON.stringify(__logs)', box) || '[]'); } catch { return []; }
  };
  try {
    vm.runInContext(
      'var __items = []; var __nowMs = 0; (function () { var d = JSON.parse(__in); __items = d.items || []; __nowMs = d.nowMs || 0; })(); delete globalThis.__in;',
      box
    );
    vm.runInContext(req.prelude, box);
  } catch (e) {
    return fail('code_error', 'Sandbox setup failed: ' + String((e && e.message) || e).slice(0, 200));
  }
  try {
    const wrapped = req.mode === 'runOnceForEachItem'
      ? '(async function () {\n"use strict";\nvar __userFn = async function ($json, $itemIndex) {\n' + req.code + '\n};\nvar __out = [];\nfor (var __i = 0; __i < __items.length; __i++) { __out.push(await __userFn(__items[__i].json, __i)); }\nreturn __out;\n})()'
      : '(async function () {\n"use strict";\n' + req.code + '\n})()';
    const script = new vm.Script(wrapped, { filename: 'flows-code-node' });
    let value = script.runInContext(box, { timeout: req.timeout });
    if (value && typeof value.then === 'function') value = await value;
    const logs = logsOut();
    let text;
    try { text = JSON.stringify(value === undefined ? null : value); }
    catch { return fail('code_error', 'The code returned a value that is not JSON-serializable.', logs); }
    if (text !== undefined && Buffer.byteLength(text) > req.maxOut) {
      return fail('code_output_too_large', 'The code returned more than the output cap allows.', logs);
    }
    process.stdout.write(JSON.stringify({ ok: true, value: text === undefined ? null : JSON.parse(text), logs }));
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    return fail(/timed out/i.test(msg) ? 'code_timeout' : 'code_error', msg, logsOut());
  }
});
