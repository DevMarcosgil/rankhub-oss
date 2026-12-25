// Flows Code node (logic.code) sandbox runner — the ONLY place Flows user
// JavaScript executes. Marcos's decision (2026-12-24) reversed the zero-eval
// rule ONLY inside a real sandbox; this module is that sandbox. It follows
// the proven in-tree shape of src/harness/code-sandbox.js (and, before it,
// src/crm/workflow-code.js):
//
//   - The code runs in a SEPARATE child Node process (code-node-child.cjs)
//     spawned with an EMPTY environment, the Node permission model with
//     nothing allowed (no fs, no child processes, no workers, no native
//     addons), a heap cap, and string code generation disallowed at the
//     process level.
//   - Inside the child, the code runs in a fresh node:vm context created
//     with codeGeneration { strings: false, wasm: false }. The context
//     holds ONLY JSON-parsed data (the incoming items) plus the helper
//     surface installed by the prelude — and the prelude itself is installed
//     by in-context scripts, so no host-realm function or object is ever
//     handed in. Every constructor chain the code can reach ends at the
//     CONTEXT realm's Function, which the codeGeneration policy refuses.
//     There is no require, no process, no fetch, no timers, no Buffer
//     except the pure-JS shim the prelude defines.
//   - The host enforces the deadline twice: the vm sync timeout inside the
//     child, and a SIGKILL from the parent at timeout + grace — an async
//     microtask spin that never yields to the vm timeout still dies.
//   - Input and output are byte-capped in BOTH directions, in the child
//     (before writing) and in the parent (stdout cap → kill).
//
// The helper surface (src/flows/code-node-prelude/*.js, plain files read
// verbatim at module load — never template literals, so what ships is
// exactly what node --check sees) is evidence-sized, not n8n-complete: it
// implements what the imported library's 4,428 Code nodes actually call
// (sampler over the import corpus, 2026-12-24): $input.all()/.first()/
// .last()/.item, $json, $item(i), $itemIndex, the legacy `items` alias, a
// Luxon-shaped DateTime subset (now/fromISO/fromFormat/fromObject/
// fromMillis, plus/minus/set/startOf/endOf, toISO/toFormat/toMillis/
// toJSDate), $now, $today, a JMESPath subset ($jmespath), a pure-JS Buffer
// subset, URLSearchParams and a URL subset, and console.log capture.
// Deliberately NOT provided (the data contract is incoming-items-only):
// $('Node') / $node cross-node access, $env, $workflow, $execution,
// $prevNode, $runIndex, $getWorkflowStaticData, require, fetch, timers.
// Code reaching for them fails closed with a ReferenceError this module
// translates into a plain-language node error.
//
// What this does NOT protect against (stated honestly, same as
// code-sandbox.js): a process-level sandbox on a shared host is not a VM or
// container — a Node/vm zero-day or kernel exploit is out of scope. It also
// cannot stop code from returning wrong answers; the flow's own gates
// (publish, external-live, downstream approvals) bound what a wrong answer
// can do, exactly as they do for every other node.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CODE_NODE_MAX_CHARS = 50000;
export const CODE_NODE_INPUT_MAX_BYTES = 4 * 1024 * 1024;
export const CODE_NODE_OUTPUT_MAX_BYTES = 1024 * 1024;
export const CODE_NODE_MAX_ITEMS = 10000;
export const CODE_NODE_MEMORY_MB = 64;
export const CODE_NODE_DEFAULT_TIMEOUT_MS = 5000;
export const CODE_NODE_MAX_TIMEOUT_MS = 10000;
export const CODE_NODE_LOG_MAX_LINES = 50;

const CHILD_PATH = fileURLToPath(new URL('./code-node-child.cjs', import.meta.url));
const PRELUDE_ALL = ['01-core.js', '02-datetime.js', '03-jmespath.js', '04-items.js']
  .map((name) => readFileSync(new URL(`./code-node-prelude/${name}`, import.meta.url), 'utf8'))
  .join('\n');

// Names that are deliberately absent from the sandbox. When user code trips
// over one, the raw ReferenceError is translated into a plain explanation.
const EXCLUDED_HELPERS = new Set([
  '$', '$node', '$env', '$workflow', '$execution', '$prevNode', '$runIndex',
  '$getWorkflowStaticData', 'require', 'process', 'fetch', 'setTimeout',
  'setInterval', 'global', 'module', 'exports'
]);

function excludedHint(error) {
  const m = /^([A-Za-z_$][\w$]*) is not defined/.exec(String(error || ''));
  if (m && EXCLUDED_HELPERS.has(m[1])) {
    return `${m[1]} is not available in the sandboxed Code node — code receives only its incoming items (no cross-node access, no env, no network, no timers, no require).`;
  }
  return null;
}

function clampTimeout(timeoutMs) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return CODE_NODE_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(n), 50), CODE_NODE_MAX_TIMEOUT_MS);
}

// runCodeNode({ code, mode, items, nowIso, timeoutMs })
//   -> { ok: true, items, logs, duration_ms }
//   -> { ok: false, code, error, logs, duration_ms }
// `items` in the result is the code's return value array-ified but NOT yet
// shaped into engine items — shaping (json wrapping, binary envelope
// conversion) is the node definition's job in node-registry.js. Never throws
// for the code's own behavior.
export function runCodeNode(
  { code, mode = 'runOnceForAllItems', items = [], nowIso = null, timeoutMs = CODE_NODE_DEFAULT_TIMEOUT_MS } = {},
  { node = process.execPath } = {}
) {
  const startedAt = Date.now();
  const done = (result) => ({ logs: [], ...result, duration_ms: Date.now() - startedAt });
  if (typeof code !== 'string' || !code.trim()) {
    return Promise.resolve(done({ ok: false, code: 'code_error', error: 'The Code node has no JavaScript to run.' }));
  }
  if (code.length > CODE_NODE_MAX_CHARS) {
    return Promise.resolve(done({
      ok: false, code: 'code_too_large',
      error: `The code is ${code.length} characters; the sandbox cap is ${CODE_NODE_MAX_CHARS}.`
    }));
  }
  if (mode !== 'runOnceForAllItems' && mode !== 'runOnceForEachItem') {
    return Promise.resolve(done({ ok: false, code: 'code_error', error: `Unknown Code node mode: ${mode}.` }));
  }
  if (!Array.isArray(items)) {
    return Promise.resolve(done({ ok: false, code: 'code_error', error: 'The Code node input must be an items array.' }));
  }
  let itemsJson;
  try { itemsJson = JSON.stringify(items); } catch {
    return Promise.resolve(done({ ok: false, code: 'code_error', error: 'The incoming items are not JSON-serializable.' }));
  }
  if (Buffer.byteLength(itemsJson) > CODE_NODE_INPUT_MAX_BYTES) {
    return Promise.resolve(done({
      ok: false, code: 'code_input_too_large',
      error: `The incoming items are larger than the sandbox input cap (${CODE_NODE_INPUT_MAX_BYTES} bytes).`
    }));
  }
  const timeout = clampTimeout(timeoutMs);
  const nowMs = nowIso ? Date.parse(nowIso) : NaN;
  const payload = JSON.stringify({
    code,
    mode,
    items,
    nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
    timeout,
    maxOut: CODE_NODE_OUTPUT_MAX_BYTES,
    prelude: PRELUDE_ALL
  });
  if (Buffer.byteLength(payload) > 12 * 1024 * 1024) {
    return Promise.resolve(done({
      ok: false, code: 'code_input_too_large',
      error: 'The Code node payload is larger than the sandbox input cap.'
    }));
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(node, [
        '--permission',
        `--max-old-space-size=${CODE_NODE_MEMORY_MB}`,
        '--disallow-code-generation-from-strings',
        CHILD_PATH
      ], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve(done({ ok: false, code: 'code_error', error: `The sandbox could not start: ${error.message}` }));
      return;
    }
    let out = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(done(result));
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ ok: false, code: 'code_timeout', error: `The code did not finish within ${timeout}ms and was stopped.` });
    }, timeout + 1500);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (Buffer.byteLength(out) > CODE_NODE_OUTPUT_MAX_BYTES + 128 * 1024) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        finish({ ok: false, code: 'code_output_too_large', error: 'The code returned more than the output cap allows.' });
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', (error) => finish({ ok: false, code: 'code_error', error: `The sandbox failed: ${error.message}` }));
    child.on('close', (exitCode) => {
      if (settled) return;
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* handled below */ }
      if (parsed && typeof parsed.ok === 'boolean') {
        if (parsed.ok) {
          const value = parsed.value;
          const rawItems = value == null ? [] : (Array.isArray(value) ? value : [value]);
          if (rawItems.length > CODE_NODE_MAX_ITEMS) {
            finish({ ok: false, code: 'code_output_too_large', error: `The code returned more than ${CODE_NODE_MAX_ITEMS} items.`, logs: parsed.logs || [] });
            return;
          }
          finish({ ok: true, items: rawItems, logs: parsed.logs || [] });
          return;
        }
        finish({
          ok: false,
          code: parsed.code || 'code_error',
          error: excludedHint(parsed.error) || parsed.error || 'The code failed.',
          logs: parsed.logs || []
        });
        return;
      }
      finish({
        ok: false, code: 'code_error',
        error: `The sandbox stopped without an answer (exit ${exitCode == null ? 'unknown' : exitCode}) — usually the memory cap or a hard crash.`
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  });
}
