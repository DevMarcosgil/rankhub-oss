// Plan takeoff MCP tools (Bluebeam Phase F). DB-free: names, mapping, refusal without confirm, stdio server over an in-memory transport.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_TOOLS, PLAN_TOOLS, toRestCall } from '../src/api/mcp-tools.js';
import { allTools } from '../src/ia.js';
import { buildStdioServer } from '../bin/rankhub-mcp.js';

const KEYS = new Set(allTools().map((t) => `${t.toolkit}/${t.slug}`));
const NAMES = Object.keys(PLAN_TOOLS);
const WRITES = NAMES.filter((n) => PLAN_TOOLS[n][3].readOnlyHint === false);
const keyOf = (path) => path.replace(/^\/api\/v1\/tools\//, '');
const argsFor = (name) => {
  const [, props, required] = PLAN_TOOLS[name];
  const a = { confirm: true };
  for (const r of required) if (!(r in a)) a[r] = props[r].enum ? props[r].enum[0] : props[r].type === 'integer' ? 1 : props[r].type === 'array' ? (r === 'markups' ? [{ id: null, type: 'length', vertices_pt: [[0, 0], [1, 1]] }] : [1, 2]) : 'x';
  return a;
};

test('plan tool names are unique and present in MCP_TOOLS', () => {
  const all = MCP_TOOLS.map((t) => t.name);
  assert.equal(new Set(all).size, all.length, 'duplicate MCP tool name');
  assert.equal(NAMES.length, 7);
  for (const n of NAMES) assert.equal(all.filter((x) => x === n).length, 1, n);
});

test('every plan tool maps to POST /api/v1/tools/field/(measure|plan) with a registry key', () => {
  for (const n of NAMES) {
    const r = toRestCall(n, argsFor(n));
    assert.ok(r && !r.local, `${n} maps to a REST call`);
    assert.equal(r.method, 'POST', n);
    assert.match(r.path, /^\/api\/v1\/tools\/field\/(measure|plan)$/, n);
    assert.ok(KEYS.has(keyOf(r.path)), `${n}: ${keyOf(r.path)} is not in ia.js allTools()`);
    assert.equal('max_rows' in r.body, false, `${n} keeps max_rows out of the body`);
  }
});

test('field_measures and field_plan are reads: filters in params, never run', () => {
  assert.deepEqual(toRestCall('field_measures', { project: 2, status: 'final', type: 'plan', q: '26-', max_rows: 5 }).body, { project: 2, params: { status: 'final', type: 'plan', q: '26-' } });
  assert.deepEqual(toRestCall('field_plan', { project: 2, measure: 52 }).body, { project: 2, params: { measure: 52 } });
  assert.equal(toRestCall('field_measures', {}).path, '/api/v1/tools/field/measure');
});

test('writes refuse without confirm and press the page button with it', () => {
  assert.deepEqual([...WRITES].sort(), ['field_plan_analyze', 'field_plan_open', 'field_plan_save', 'field_plan_scale']);
  for (const n of WRITES) {
    for (const confirm of [undefined, false, 'true', 1]) {
      const r = toRestCall(n, { ...argsFor(n), confirm });
      assert.ok(r.local?.isError, `${n} confirm=${confirm}`);
      assert.match(r.local.content[0].text, /confirm_required/);
      assert.equal(r.path, undefined);
    }
  }
  const o = toRestCall('field_plan_open', { job_id: 312, document_id: 9, confirm: true });
  assert.equal(o.path, '/api/v1/tools/field/plan');
  assert.deepEqual(o.body, { run: true, confirm: true, action: 'plan-open', params: { job_id: 312, document_id: 9 } });
  const base = { job_id: 312, measure_id: 52, page_id: 7, revision: 2 };
  const sc = toRestCall('field_plan_scale', { ...base, method: 'points', p1_pt: [12, 34], p2_pt: [112, 34], ref_len: 20, ref_unit: 'ft', confirm: true });
  assert.deepEqual(sc.body, { run: true, confirm: true, action: 'plan-scale', params: { ...base, method: 'points', p1_pt: '[12,34]', p2_pt: '[112,34]', ref_len: 20, ref_unit: 'ft' } });
  const ra = toRestCall('field_plan_scale', { ...base, method: 'ratio', ratio_text: '1/4in = 1ft', page_range: '1-2', confirm: true });
  assert.deepEqual(ra.body, { run: true, confirm: true, action: 'plan-scale', params: { ...base, method: 'ratio', ratio_text: '1/4in = 1ft', page_range: '1-2' } });
  const pd = toRestCall('field_plan_scale', { ...base, method: 'pdf', viewport_id: 'vp1', confirm: true });
  assert.deepEqual(pd.body, { run: true, confirm: true, action: 'plan-scale', params: { ...base, method: 'pdf', viewport_id: 'vp1' } });
  const mk = [{ id: null, type: 'length', subject: 'Roof', vertices_pt: [[0, 0], [10, 0]] }];
  const sv = toRestCall('field_plan_save', { ...base, markups: mk, confirm: true });
  assert.deepEqual(sv.body, { run: true, confirm: true, action: 'plan-save', params: { ...base, markups: JSON.stringify(mk) } });
  assert.deepEqual(JSON.parse(sv.body.params.markups)[0].vertices_pt, [[0, 0], [10, 0]]);
});

test('schemas: required lists, enums and array shapes', () => {
  const req = (n) => PLAN_TOOLS[n][2];
  assert.deepEqual(req('field_plan'), ['measure']);
  assert.deepEqual(req('field_plan_open'), ['confirm', 'job_id', 'document_id']);
  assert.deepEqual(req('field_plan_scale'), ['confirm', 'job_id', 'measure_id', 'page_id', 'revision', 'method']);
  assert.deepEqual(req('field_plan_save'), ['confirm', 'job_id', 'measure_id', 'page_id', 'revision', 'markups']);
  assert.deepEqual(req('field_plan_analyze'), ['confirm', 'job_id', 'measure_id']);
  assert.deepEqual(req('field_plan_analysis'), ['job_id', 'measure_id']);
  assert.deepEqual(req('field_measures'), []);
  const sc = PLAN_TOOLS.field_plan_scale[1];
  assert.deepEqual(sc.method.enum, ['points', 'ratio', 'pdf']);
  assert.equal(sc.p1_pt.type, 'array'); assert.equal(sc.p1_pt.minItems, 2); assert.equal(sc.p1_pt.maxItems, 2);
  assert.equal(PLAN_TOOLS.field_plan_save[1].markups.type, 'array');
  assert.deepEqual(PLAN_TOOLS.field_measures[1].status.enum, ['draft', 'final']);
  for (const t of MCP_TOOLS.filter((x) => NAMES.includes(x.name))) {
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
    for (const r of t.inputSchema.required) assert.ok(r in t.inputSchema.properties, `${t.name}: ${r}`);
    assert.ok(t.description.length > 20, t.name);
  }
});

test('descriptions carry the rules an agent needs', () => {
  assert.match(PLAN_TOOLS.field_plan_save[0], /whole list/);
  assert.match(PLAN_TOOLS.field_plan_save[0], /id: null/);
  assert.match(PLAN_TOOLS.field_plan_open[0], /one (sheet|page) per minute|poll/i);
  assert.match(PLAN_TOOLS.field_plan_open[0], /ready/);
  assert.match(PLAN_TOOLS.field_plan_scale[0], /409/);
  assert.match(PLAN_TOOLS.field_plan_save[0], /403/);
  // a read refusal is a normal result with statusCode in the body, not an isError result
  for (const t of ['field_measures', 'field_plan']) assert.match(PLAN_TOOLS[t][0], /normal result with `statusCode` 403/, t);
  assert.match(PLAN_TOOLS.field_plan[0], /404 \(unknown measure\)/);
  assert.match(PLAN_TOOLS.field_measures[0], /`field_measure` \(singular\)/);
  assert.match(PLAN_TOOLS.field_plan_open[0], /pages \(a count of sheets in both cases\)/);
});

test('field_plan_analyze presses plan-analyze with confirm; field_plan_analysis is a read of the plan-analysis action', () => {
  const base = { job_id: 312, measure_id: 52 };
  assert.deepEqual(toRestCall('field_plan_analyze', { ...base, question: 'What roof?', pages: [1, 3], confirm: true }).body,
    { run: true, confirm: true, action: 'plan-analyze', params: { ...base, question: 'What roof?', pages: '[1,3]' } });
  assert.deepEqual(toRestCall('field_plan_analyze', { ...base, confirm: true }).body, { run: true, confirm: true, action: 'plan-analyze', params: base });
  assert.match(toRestCall('field_plan_analyze', base).local.content[0].text, /confirm_required/);
  const rd = toRestCall('field_plan_analysis', { ...base, analysis_id: 9, project: 2 });
  assert.equal(rd.path, '/api/v1/tools/field/plan');
  assert.deepEqual(rd.body, { project: 2, params: { read_action: 'plan-analysis', ...base, analysis_id: 9 } });
  assert.equal('run' in rd.body, false, 'a read never runs');
  assert.match(PLAN_TOOLS.field_plan_analyze[0], /never measures/); assert.match(PLAN_TOOLS.field_plan_analyze[0], /409/); assert.match(PLAN_TOOLS.field_plan_analyze[0], /costs real AI money/);
  assert.match(PLAN_TOOLS.field_plan_analysis[0], /printed on a sheet/);
});

test('stdio server: field_plan_save without confirm is an isError result', async () => {
  const calls = [];
  const server = buildStdioServer(async (rest) => { calls.push(rest); return { status: 200, body: { ok: true } }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const refused = await client.callTool({ name: 'field_plan_save', arguments: { job_id: 1, measure_id: 2, page_id: 3, revision: 1, markups: [] } });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 0);
  const read = await client.callTool({ name: 'field_plan', arguments: { measure: 2 } });
  assert.equal(read.isError, false);
  assert.deepEqual(calls, [{ method: 'POST', path: '/api/v1/tools/field/plan', body: { params: { measure: 2 } } }]);
  await client.close(); await server.close();
});
