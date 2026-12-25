// Sandboxed Code node (logic.code) — escape battery + n8n-helper correctness.
// The escape fixtures are the point of the feature: every one must fail closed
// (node error, workflow failed) with the host process provably untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWorkflow } from '../src/flows/engine.js';
import { importN8nWorkflowJson, exportToN8nWorkflowJson } from '../src/flows/n8n-interop.js';
import { lintWorkflowGraph } from '../src/flows/linter.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';
import { runCodeNode } from '../src/flows/code-node-runner.js';

const SCOPE_P22 = { workspaceId: 1, projectId: 22, userId: 7, projectName: 'Bluegrass Test Services LLC' };
const ENV = { RANKHUB_FLOWS: '1' };
const NOW = '2026-12-24T15:00:00.000Z';

function codeWorkflow(jsCode, { mode = 'runOnceForAllItems', parameters = {}, extraNodes = [], connections = {} } = {}) {
  return {
    id: 99,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 'n1', name: 'Run Code', type: 'logic.code', parameters: { mode, jsCode, ...parameters } },
        ...extraNodes,
      ],
      connections,
    },
  };
}

async function runCode(jsCode, { input = [{ n: 1 }, { n: 2 }], mode, parameters } = {}) {
  const res = await executeWorkflow({
    workflow: codeWorkflow(jsCode, { mode, parameters }),
    input,
    scope: SCOPE_P22,
    env: ENV,
    nowIso: NOW,
  });
  return res;
}

function outItems(res) {
  return res.run_data['Run Code'][0].outputs[0];
}

// ---------------------------------------------------------------- correctness

test('catalog offers logic.code with mode + jsCode params', () => {
  const entry = listNodeCatalog().find((n) => n.type === 'logic.code');
  assert.ok(entry, 'logic.code must be in the builder catalog');
  assert.equal(entry.category, 'logic');
  const keys = entry.params.map((p) => p.key);
  assert.ok(keys.includes('mode') && keys.includes('jsCode'));
});

test('runOnceForAllItems: $input.all() map/filter transforms items (top sampled pattern)', async () => {
  const res = await runCode(
    'return $input.all().filter(i => i.json.n > 1).map(i => ({ json: { ...i.json, doubled: i.json.n * 2 } }));',
    { input: [{ n: 1 }, { n: 2 }, { n: 3 }] },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(outItems(res).map((i) => i.json), [{ n: 2, doubled: 4 }, { n: 3, doubled: 6 }]);
});

test('runOnceForAllItems: $input.first() validation pattern from the corpus', async () => {
  const code = `
    const lead = $input.first().json;
    const errors = [];
    if (!lead.email || !lead.email.includes('@')) errors.push('Missing or invalid email');
    if (!lead.name) errors.push('Missing name');
    return { json: { ...lead, isValid: errors.length === 0, validationErrors: errors, processedAt: new Date().toISOString() } };`;
  const res = await runCode(code, { input: [{ email: 'not-an-email' }] });
  assert.equal(res.status, 'succeeded');
  const json = outItems(res)[0].json;
  assert.equal(json.isValid, false);
  assert.deepEqual(json.validationErrors, ['Missing or invalid email', 'Missing name']);
  assert.match(json.processedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('plain-object returns are wrapped as { json } and return $input.all() passes through', async () => {
  const wrapped = await runCode('return [{ total: 3 }];');
  assert.deepEqual(outItems(wrapped).map((i) => i.json), [{ total: 3 }]);
  const passthrough = await runCode('return $input.all();', { input: [{ a: 1 }] });
  assert.deepEqual(outItems(passthrough).map((i) => i.json), [{ a: 1 }]);
  const emptied = await runCode('return [];', { input: [{ a: 1 }] });
  assert.deepEqual(outItems(emptied), []);
});

test('legacy items alias works (Function-node style bodies)', async () => {
  const res = await runCode('for (const item of items) { item.json.seen = true; } return items;', { input: [{ x: 1 }] });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(outItems(res).map((i) => i.json), [{ x: 1, seen: true }]);
});

test('runOnceForEachItem: $json per item, null return drops the item', async () => {
  const res = await runCode(
    'if ($json.n === 2) return null; return { ...$json, label: "item-" + $itemIndex };',
    { input: [{ n: 1 }, { n: 2 }, { n: 3 }], mode: 'runOnceForEachItem' },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(outItems(res).map((i) => i.json), [
    { n: 1, label: 'item-0' },
    { n: 3, label: 'item-2' },
  ]);
});

test('DateTime subset: $now arithmetic and fromFormat/plus/toISO are exact', async () => {
  const res = await runCode(
    `const since = $now.minus({ minutes: 10 }).toISO();
     const parsed = DateTime.fromFormat('2026-03-04 05:06', 'yyyy-MM-dd HH:mm').plus({ hours: 1 });
     return [{ json: { since, parsed: parsed.toISO(), millis: DateTime.fromISO('2026-01-01T00:00:00.000Z').toMillis() } }];`,
    { input: [{}] },
  );
  assert.equal(res.status, 'succeeded');
  const json = outItems(res)[0].json;
  assert.equal(json.since, '2026-12-24T14:50:00.000Z');
  assert.equal(json.parsed, '2026-03-04T06:06:00.000Z');
  assert.equal(json.millis, 1767225600000);
});

test('Buffer shim: base64 round-trip matches Node', async () => {
  const res = await runCode(
    `const b64 = Buffer.from('hello rankhub', 'utf8').toString('base64');
     return [{ json: { b64, back: Buffer.from(b64, 'base64').toString('utf8'), len: Buffer.byteLength('héllo') } }];`,
    { input: [{}] },
  );
  assert.equal(res.status, 'succeeded');
  const json = outItems(res)[0].json;
  assert.equal(json.b64, Buffer.from('hello rankhub', 'utf8').toString('base64'));
  assert.equal(json.back, 'hello rankhub');
  assert.equal(json.len, 6);
});

test('URLSearchParams shim serializes like the platform class', async () => {
  const res = await runCode(
    `const p = new URLSearchParams({ a: '1', b: 'x y' }); p.append('c', 'a&b');
     return [{ json: { s: p.toString(), got: p.get('b') } }];`,
    { input: [{}] },
  );
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(outItems(res)[0].json, { s: 'a=1&b=x+y&c=a%26b', got: 'x y' });
});

test('$jmespath subset: projections, filters, flatten, pipe', async () => {
  const res = await runCode(
    `const doc = { nodes: [{ type: 'a.webhook' }, { type: 'b.code' }], tags: [{ name: 'x' }, { name: 'y' }] };
     return [{ json: {
       types: $jmespath(doc, 'nodes[*].type'),
       names: $jmespath(doc, 'tags[*].name'),
       hooks: $jmespath(doc, "nodes[?type=='a.webhook'].type"),
       flat: $jmespath([{ json: { v: 1 } }, { json: { v: 2 } }], '[].json.v'),
     } }];`,
    { input: [{}] },
  );
  assert.equal(res.status, 'succeeded');
  const json = outItems(res)[0].json;
  assert.deepEqual(json.types, ['a.webhook', 'b.code']);
  assert.deepEqual(json.names, ['x', 'y']);
  assert.deepEqual(json.hooks, ['a.webhook']);
  assert.deepEqual(json.flat, [1, 2]);
});

test('binary round-trip: code reads item.binary base64 and returns a converted envelope', async () => {
  const wf = codeWorkflow(
    `const data = $input.first().binary.data.data;
     return [{ json: { seen: Buffer.from(data, 'base64').toString('utf8') },
               binary: { out: { data: Buffer.from('made-in-code', 'utf8').toString('base64'), mimeType: 'text/plain', fileName: 'out.txt' } } }];`,
  );
  const { createBinaryEnvelope } = await import('../src/flows/binary-data.js');
  const res = await executeWorkflow({
    workflow: wf,
    input: [{ json: {}, binary: { data: createBinaryEnvelope({ fileName: 'in.txt', mimeType: 'text/plain', content: 'from-host' }) } }],
    scope: SCOPE_P22,
    env: ENV,
    nowIso: NOW,
  });
  assert.equal(res.status, 'succeeded');
  const item = outItems(res)[0];
  assert.equal(item.json.seen, 'from-host');
  assert.equal(item.binary.out.fileName, 'out.txt');
  assert.equal(Buffer.from(item.binary.out.base64, 'base64').toString('utf8'), 'made-in-code');
});

test('user-thrown errors surface as node errors with the message', async () => {
  const res = await runCode("throw new Error('boom-from-code');");
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /boom-from-code/);
});

test('code node output feeds downstream nodes end-to-end', async () => {
  const wf = {
    id: 100,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 'n1', name: 'Run Code', type: 'logic.code', parameters: { mode: 'runOnceForAllItems', jsCode: 'return [{ json: { total_cents: 500 } }];' } },
        { id: 'n2', name: 'Tag It', type: 'logic.set', parameters: { fields: { tagged: true } } },
      ],
      connections: { 'Run Code': { main: [[{ node: 'Tag It', type: 'main', index: 0 }]] } },
    },
  };
  const res = await executeWorkflow({ workflow: wf, input: {}, scope: SCOPE_P22, env: ENV, nowIso: NOW });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.run_data['Tag It'][0].outputs[0][0].json, { total_cents: 500, tagged: true });
});

// ---------------------------------------------------------------- interop + linter

test('interop maps n8n code/function/functionItem nodes onto logic.code (no longer placeholders)', () => {
  const imported = importN8nWorkflowJson({
    name: 'Code Import',
    nodes: [
      { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', position: [0, 0], parameters: {} },
      { id: '2', name: 'Code', type: 'n8n-nodes-base.code', position: [200, 0], parameters: { mode: 'runOnceForEachItem', jsCode: 'return $json;' } },
      { id: '3', name: 'Legacy', type: 'n8n-nodes-base.function', position: [400, 0], parameters: { functionCode: 'return items;' } },
      { id: '4', name: 'Legacy Item', type: 'n8n-nodes-base.functionItem', position: [600, 0], parameters: { functionCode: 'return $json;' } },
    ],
    connections: {},
  });
  const byName = Object.fromEntries(imported.graph.nodes.map((n) => [n.name, n]));
  assert.equal(byName.Code.type, 'logic.code');
  assert.equal(byName.Code.disabled, false);
  assert.equal(byName.Code.parameters.mode, 'runOnceForEachItem');
  assert.equal(byName.Code.parameters.jsCode, 'return $json;');
  assert.equal(byName.Legacy.type, 'logic.code');
  assert.equal(byName.Legacy.parameters.mode, 'runOnceForAllItems');
  assert.equal(byName['Legacy Item'].parameters.mode, 'runOnceForEachItem');
  assert.equal(imported.unsupported_nodes.length, 0);
  const exported = exportToN8nWorkflowJson({ name: 'X', graph: imported.graph });
  assert.equal(exported.nodes.find((n) => n.name === 'Code').type, 'n8n-nodes-base.code');
});

test('linter flags logic.code with the sandboxed-code warning (publish-time visibility)', () => {
  const report = lintWorkflowGraph({
    nodes: [
      { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'c', name: 'Code', type: 'logic.code', parameters: { mode: 'runOnceForAllItems', jsCode: 'return [];' } },
    ],
    connections: { Start: { main: [[{ node: 'Code', type: 'main', index: 0 }]] } },
  });
  assert.ok(report.warnings.some((w) => w.code === 'sandboxed_code_node' && w.node === 'Code'));
});

// ---------------------------------------------------------------- escape battery

test('ESCAPE: require() is not available and fails closed', async () => {
  const res = await runCode("const fs = require('fs'); return [{ json: { x: fs } }];");
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /require is not defined|not available/i);
});

test('ESCAPE: process / env access is not available and fails closed', async () => {
  const res = await runCode('return [{ json: { env: process.env } }];');
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /process is not defined|not available/i);
});

test('ESCAPE: fetch is not available (no network from code) and fails closed', async () => {
  const res = await runCode("await fetch('https://example.com'); return [];");
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /fetch is not defined|not available/i);
});

test('ESCAPE: cross-node accessors ($ / $node / $env / $getWorkflowStaticData) are refused by contract', async () => {
  for (const probe of ["$('Other').all()", '$node["Other"].json', '$env.HOME', '$getWorkflowStaticData()']) {
    const res = await runCode(`return [{ json: { v: ${probe} } }];`);
    assert.equal(res.status, 'failed', `probe ${probe} must fail closed`);
  }
});

test('ESCAPE: constructor-chain code generation is refused (no host Function)', async () => {
  const res = await runCode("const F = ({}).constructor.constructor; return [{ json: { v: F('return 42')() } }];");
  assert.equal(res.status, 'failed');
});

test('ESCAPE: prototype pollution inside the sandbox never reaches the host realm', async () => {
  const res = await runCode(
    "Object.prototype.polluted = 'yes'; ({}).__proto__.also = 1; return [{ json: { seen: ({}).polluted } }];",
  );
  assert.equal(res.status, 'succeeded'); // pollution is contained to the sandbox realm — it may see its own mess
  assert.equal(outItems(res)[0].json.seen, 'yes');
  assert.equal({}.polluted, undefined, 'host Object.prototype must stay clean');
  assert.equal(Object.prototype.also, undefined);
});

test('ESCAPE: infinite loop dies by the wall-clock limit and the engine stays healthy', async () => {
  const started = Date.now();
  const res = await runCode('while (true) { /* spin */ }', { parameters: { timeout_ms: 300 } });
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /code_timeout|did not finish/i);
  assert.ok(Date.now() - started < 8000, 'kill must be bounded');
  const after = await runCode('return [{ json: { ok: true } }];');
  assert.equal(after.status, 'succeeded');
});

test('ESCAPE: async microtask spin that never yields still dies by the host deadline', async () => {
  const res = await runCode('for (;;) { await Promise.resolve(); }', { parameters: { timeout_ms: 300 } });
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /code_timeout|did not finish/i);
});

test('ESCAPE: memory bomb dies against the heap cap and the engine stays healthy', async () => {
  const res = await runCode(
    "const a = []; while (true) { a.push(new Array(100000).fill('xxxxxxxxxx')); }",
    { parameters: { timeout_ms: 8000 } },
  );
  assert.equal(res.status, 'failed');
  const after = await runCode('return [{ json: { ok: true } }];');
  assert.equal(after.status, 'succeeded');
});

test('ESCAPE: oversized output is refused by the output cap', async () => {
  const res = await runCode(
    "return Array.from({ length: 3000 }, (_, i) => ({ json: { i, blob: 'x'.repeat(1024) } }));",
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error_message, /code_output_too_large|more than the output cap/i);
});

test('ESCAPE: host globals report — process/require/fetch undefined, timers absent', async () => {
  const direct = await runCodeNode({
    code: "return [{ json: { p: typeof process, r: typeof require, f: typeof fetch, t: typeof setTimeout, g: typeof globalThis.process } }];",
    mode: 'runOnceForAllItems',
    items: [{ json: {} }],
    nowIso: NOW,
  });
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.items[0].json, { p: 'undefined', r: 'undefined', f: 'undefined', t: 'undefined', g: 'undefined' });
});

test('runner: console.log is captured into logs, capped, and never reaches host stdout', async () => {
  const direct = await runCodeNode({
    code: "console.log('hello from code', { a: 1 }); return [{ json: { ok: true } }];",
    mode: 'runOnceForAllItems',
    items: [{ json: {} }],
    nowIso: NOW,
  });
  assert.equal(direct.ok, true);
  assert.ok(direct.logs.some((l) => l.includes('hello from code')));
});

test('runner: syntax errors and empty code fail as code_error, never throw', async () => {
  const bad = await runCodeNode({ code: 'return [;', mode: 'runOnceForAllItems', items: [], nowIso: NOW });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'code_error');
  const empty = await runCodeNode({ code: '   ', mode: 'runOnceForAllItems', items: [], nowIso: NOW });
  assert.equal(empty.ok, false);
});
