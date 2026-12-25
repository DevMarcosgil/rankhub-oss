// Flows visual builder (2026-12-15, Claude): n8n-style canvas over the
// existing Flows engine. Pure tests, no DB: the shared graph module, the
// registry param schemas behind the config panel, the palette grouping,
// and both builder page routes (Classic + ROS) on the in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { mountRankHubFlows } from '../src/routes/flows-plugin.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';

// public/flows-graph.js is a browser script (package is ESM): load it the
// same way test/crm.workflow-builder.pure.test.js loads workflow-graph.js.
const require = createRequire(import.meta.url);
const vm = require('node:vm');
const graphCtx = {};
graphCtx.globalThis = graphCtx;
vm.createContext(graphCtx);
vm.runInContext(fs.readFileSync(new URL('../public/flows-graph.js', import.meta.url), 'utf8'), graphCtx);
const G = graphCtx.FlowsGraph;
// Objects built inside the vm realm carry that realm's prototypes, which
// deepStrictEqual rejects even for identical values — compare via JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sampleGraph() {
  return {
    nodes: [
      { id: 'n_trigger', name: 'Bid Submitted', type: 'trigger.rankhub_event', position: [80, 140], parameters: { event_key: 'bid.submitted' }, custom_keep: { a: 1 } },
      { id: 'n_wait', name: 'Wait 2 Days', type: 'logic.wait', position: [340, 140], parameters: { delay_minutes: 2880 } },
      { id: 'n_if', name: 'Big Job?', type: 'logic.if', parameters: { field: 'amount', operator: 'gt', value: 5000 } },
      { id: 'n_email', name: 'Draft Email', type: 'external.email_draft', parameters: { to: '{{ $json.email }}', subject: 'Hi', body: 'Body' } },
    ],
    connections: {
      'Bid Submitted': { main: [[{ node: 'Wait 2 Days', type: 'main', index: 0 }]] },
      'Wait 2 Days': { main: [[{ node: 'Big Job?', type: 'main', index: 0 }]] },
      'Big Job?': { main: [[{ node: 'Draft Email', type: 'main', index: 0 }], []] },
    },
    sticky_notes: [{ id: 's1', content: 'owner note — must survive' }],
    future_top_level: { keep: true },
  };
}

// ---------- pure graph module ----------

test('graph: normalize fills defaults without dropping unknown fields', () => {
  const g = G.normalizeGraph(sampleGraph());
  assert.equal(g.nodes.length, 4);
  assert.deepEqual(plain(g.sticky_notes), [{ id: 's1', content: 'owner note — must survive' }]);
  assert.deepEqual(plain(g.future_top_level), { keep: true });
  assert.deepEqual(plain(g.nodes[0].custom_keep), { a: 1 });
  for (const n of g.nodes) {
    assert.ok(Array.isArray(n.position), `${n.name} has a position after normalize`);
    assert.ok(n.parameters && typeof n.parameters === 'object');
  }
  assert.deepEqual(plain(G.normalizeGraph(null)), { nodes: [], connections: {} });
  assert.deepEqual(plain(G.normalizeGraph({})), { nodes: [], connections: {} });
});

test('graph: edges() derives port-to-port edges from n8n connections', () => {
  const edges = G.edges(sampleGraph());
  assert.equal(edges.length, 3);
  assert.deepEqual(
    plain(edges.map((e) => `${e.from}:${e.outputIndex}->${e.to}`).sort()),
    ['Bid Submitted:0->Wait 2 Days', 'Big Job?:0->Draft Email', 'Wait 2 Days:0->Big Job?'],
  );
});

test('graph: connect adds an edge once, disconnect removes exactly it', () => {
  let g = sampleGraph();
  g = G.connect(g, 'Wait 2 Days', 'Draft Email', 0);
  assert.equal(G.edges(g).filter((e) => e.from === 'Wait 2 Days' && e.to === 'Draft Email').length, 1);
  g = G.connect(g, 'Wait 2 Days', 'Draft Email', 0); // duplicate connect is a no-op
  assert.equal(G.edges(g).filter((e) => e.from === 'Wait 2 Days' && e.to === 'Draft Email').length, 1);
  g = G.disconnect(g, 'Wait 2 Days', 'Draft Email', 0);
  assert.equal(G.edges(g).filter((e) => e.from === 'Wait 2 Days' && e.to === 'Draft Email').length, 0);
  assert.equal(G.edges(g).length, 3, 'other edges untouched');
  // self-connection and unknown nodes are refused
  assert.equal(G.edges(G.connect(g, 'Wait 2 Days', 'Wait 2 Days', 0)).length, 3);
  assert.equal(G.edges(G.connect(g, 'Wait 2 Days', 'Ghost', 0)).length, 3);
});

test('graph: branch outputs connect on their own output index (IF false arm)', () => {
  let g = sampleGraph();
  g = G.connect(g, 'Big Job?', 'Wait 2 Days', 1);
  const e = G.edges(g).find((x) => x.from === 'Big Job?' && x.outputIndex === 1);
  assert.ok(e && e.to === 'Wait 2 Days');
  assert.equal(g.connections['Big Job?'].main[1][0].node, 'Wait 2 Days');
});

test('graph: moveNode writes position and nothing else changes', () => {
  const before = sampleGraph();
  const g = G.moveNode(before, 'n_wait', 500, 260);
  const moved = g.nodes.find((n) => n.id === 'n_wait');
  assert.deepEqual(plain(moved.position), [500, 260]);
  assert.deepEqual(plain(before.nodes.find((n) => n.id === 'n_wait').position), [340, 140], 'input not mutated');
});

test('graph: renameNode rewrites connection keys and targets', () => {
  const g = G.renameNode(sampleGraph(), 'n_wait', 'Wait 3 Days');
  assert.ok(g.connections['Wait 3 Days'], 'source key renamed');
  assert.ok(!g.connections['Wait 2 Days']);
  assert.equal(g.connections['Bid Submitted'].main[0][0].node, 'Wait 3 Days', 'inbound target renamed');
  assert.equal(G.edges(g).length, 3);
  // renaming to an existing name is refused
  const g2 = G.renameNode(sampleGraph(), 'n_wait', 'Draft Email');
  assert.ok(g2.nodes.some((n) => n.name === 'Wait 2 Days'));
});

test('graph: addNode makes a unique name/id at a free position; removeNode cleans all edges', () => {
  let g = sampleGraph();
  g = G.addNode(g, { type: 'logic.wait', label: 'Wait 2 Days' });
  const names = g.nodes.map((n) => n.name);
  assert.equal(new Set(names).size, names.length, 'names stay unique');
  const added = g.nodes[g.nodes.length - 1];
  assert.equal(added.type, 'logic.wait');
  assert.ok(Array.isArray(added.position));
  g = G.removeNode(g, 'n_wait');
  assert.ok(!g.nodes.some((n) => n.id === 'n_wait'));
  assert.equal(G.edges(g).length, 1, 'only Big Job? -> Draft Email survives');
  assert.ok(!g.connections['Wait 2 Days']);
});

test('graph: autoLayout lays out by graph depth, left to right, deterministically', () => {
  const bare = sampleGraph();
  for (const n of bare.nodes) delete n.position;
  const g = G.autoLayout(bare);
  const pos = Object.fromEntries(g.nodes.map((n) => [n.name, n.position]));
  assert.ok(pos['Bid Submitted'][0] < pos['Wait 2 Days'][0]);
  assert.ok(pos['Wait 2 Days'][0] < pos['Big Job?'][0]);
  assert.ok(pos['Big Job?'][0] < pos['Draft Email'][0]);
  const again = G.autoLayout(bare);
  assert.deepEqual(plain(Object.fromEntries(again.nodes.map((n) => [n.name, n.position]))), plain(pos), 'deterministic');
  // a graph that already has positions is left alone by normalize
  const kept = G.normalizeGraph(sampleGraph());
  assert.deepEqual(plain(kept.nodes[1].position), [340, 140]);
});

test('graph: full round-trip through JSON preserves nodes, edges, positions, unknown fields', () => {
  let g = sampleGraph();
  g = G.moveNode(g, 'n_if', 620, 300);
  g = G.connect(g, 'Big Job?', 'Draft Email', 1);
  const revived = JSON.parse(JSON.stringify(g));
  assert.deepEqual(G.edges(revived).length, 4);
  assert.deepEqual(revived.nodes.find((n) => n.id === 'n_if').position, [620, 300]);
  assert.deepEqual(revived.sticky_notes, [{ id: 's1', content: 'owner note — must survive' }]);
  assert.deepEqual(revived.nodes[0].custom_keep, { a: 1 });
});

// ---------- registry param schemas + palette ----------

test('registry: every catalog node carries a params schema; known nodes expose their real keys', () => {
  const catalog = listNodeCatalog();
  assert.equal(catalog.length, 52);
  for (const n of catalog) {
    assert.ok(Array.isArray(n.params), `${n.type} has a params array`);
  }
  const byType = Object.fromEntries(catalog.map((n) => [n.type, n]));
  const keys = (t) => byType[t].params.map((p) => p.key);
  assert.deepEqual(keys('logic.if'), ['field', 'operator', 'value', 'conditions', 'combinator']);
  assert.deepEqual(keys('external.email_draft'), ['to', 'subject', 'body']);
  assert.ok(keys('external.sms_draft').includes('message'));
  assert.ok(keys('trigger.rankhub_event').includes('event_key'));
  assert.ok(keys('logic.wait').includes('delay_minutes'));
  for (const n of catalog) {
    for (const p of n.params) {
      assert.ok(p.key && p.label && p.kind, `${n.type}.${p.key} is a complete field def`);
      assert.ok(['text', 'number', 'boolean', 'select', 'textarea', 'json'].includes(p.kind), `${n.type}.${p.key} kind ${p.kind} is supported`);
      if (p.kind === 'select') assert.ok(Array.isArray(p.options) && p.options.length > 0, `${n.type}.${p.key} select has options`);
    }
  }
});

test('palette: grouping covers every catalog type exactly once, triggers first', () => {
  const catalog = listNodeCatalog();
  const groups = G.paletteGroups(catalog);
  const seen = groups.flatMap((g) => g.nodes.map((n) => n.type));
  assert.equal(seen.length, catalog.length);
  assert.deepEqual([...seen].sort(), catalog.map((n) => n.type).sort());
  assert.equal(groups[0].id, 'trigger');
  const rankhub = groups.find((g) => g.id === 'rankhub');
  assert.ok(rankhub && rankhub.nodes.every((n) => n.type.startsWith('rankhub.')));
});

// ---------- builder page routes (both shells) ----------

function createMiniApp() {
  const routes = [];
  const register = (method, routePath, opts, handler) => {
    const h = typeof opts === 'function' ? opts : handler;
    routes.push({ method, path: routePath, handler: h });
  };
  return {
    routes,
    get: (p, o, h) => register('GET', p, o, h),
    post: (p, o, h) => register('POST', p, o, h),
    patch: (p, o, h) => register('PATCH', p, o, h),
    delete: (p, o, h) => register('DELETE', p, o, h),
    async inject({ method, url, body = {}, params = {}, query = {}, headers = {}, scope = null }) {
      const match = routes.find((r) => r.method === method && r.path === url);
      if (!match) return { statusCode: 404, body: { ok: false, error: 'route_not_found' } };
      let statusCode = 200;
      let payload = null;
      const reply = {
        code(c) { statusCode = c; return reply; },
        header() { return reply; },
        send(d) { payload = d; return reply; },
      };
      await match.handler({ body, params, query, headers, packScope: scope }, reply);
      return { statusCode, body: payload };
    },
  };
}

const SCOPE = { workspaceId: 1, projectId: 2, userId: 7, projectName: 'Acme Roofing' };

async function seedFlow(app) {
  const created = await app.inject({
    method: 'POST', url: '/api/flows', scope: SCOPE,
    body: { name: 'Builder Fixture', status: 'draft', trigger_kind: 'manual', graph: sampleGraph() },
  });
  assert.equal(created.statusCode, 201);
  return created.body.workflow;
}

test('routes: Classic builder page serves the flow, catalog and graph', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  const wf = await seedFlow(app);
  const page = await app.inject({ method: 'GET', url: '/flows/build/:id', params: { id: String(wf.id) }, scope: SCOPE });
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.ok, true);
  assert.equal(page.body.view, 'flows/build.ejs');
  assert.equal(page.body.workflow.id, wf.id);
  assert.equal(page.body.nodeCatalog.length, 52);
  const other = await app.inject({ method: 'GET', url: '/flows/build/:id', params: { id: String(wf.id) }, scope: { workspaceId: 1, projectId: 99, userId: 7 } });
  assert.equal(other.statusCode, 404, 'cross-project builder access is refused');
  const missing = await app.inject({ method: 'GET', url: '/flows/build/:id', params: { id: '99999' }, scope: SCOPE });
  assert.equal(missing.statusCode, 404);
});

test('routes: ROS builder page serves the same flow and the ROS list links to it', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  const wf = await seedFlow(app);
  const page = await app.inject({ method: 'GET', url: '/ros/flows/build/:id', params: { id: String(wf.id) }, scope: SCOPE });
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.ok, true);
  assert.equal(page.body.shell, 'ros');
  assert.equal(page.body.view, 'ros/page-flows-build.ejs');
  assert.equal(page.body.workflow.id, wf.id);
  assert.equal(page.body.workflow.graph_json, wf.graph_json, 'same stored definition as Classic');
  const list = await app.inject({ method: 'GET', url: '/ros/flows', scope: SCOPE });
  const row = list.body.workflows.find((w) => w.id === wf.id);
  assert.equal(row.builder_href, `/ros/flows/build/${wf.id}?project=2`);
});

test('routes: a graph edited "in ROS" saves through the same API and reopens identical in Classic', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  const wf = await seedFlow(app);
  // Simulate the ROS builder: move a node, add a branch connection, save.
  let g = JSON.parse(wf.graph_json);
  g = G.moveNode(g, 'n_email', 900, 320);
  g = G.connect(g, 'Big Job?', 'Draft Email', 1);
  const saved = await app.inject({
    method: 'PATCH', url: '/api/flows/:id', params: { id: String(wf.id) }, scope: SCOPE,
    body: { graph: g, change_summary: 'Visual builder update' },
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.workflow.status, 'draft', 'saving never publishes a draft');
  const classic = await app.inject({ method: 'GET', url: '/flows/build/:id', params: { id: String(wf.id) }, scope: SCOPE });
  const reopened = JSON.parse(classic.body.workflow.graph_json);
  assert.deepEqual(reopened.nodes.find((n) => n.id === 'n_email').position, [900, 320]);
  assert.equal(G.edges(reopened).length, 4);
  assert.deepEqual(reopened.sticky_notes, [{ id: 's1', content: 'owner note — must survive' }], 'unknown fields survive the round-trip');
});

test('views: builder templates and client scripts exist and wire the graph module', () => {
  for (const rel of ['views/flows/build.ejs', 'views/ros/page-flows-build.ejs', 'public/flows-builder.js', 'public/flows-builder-ros.js', 'public/flows-graph.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} exists`);
  }
  const classic = fs.readFileSync(path.join(ROOT, 'views/flows/build.ejs'), 'utf8');
  assert.ok(classic.includes('flows-graph.js') && classic.includes('flows-builder.js'));
  const ros = fs.readFileSync(path.join(ROOT, 'views/ros/page-flows-build.ejs'), 'utf8');
  assert.ok(ros.includes('flows-graph.js') && ros.includes('flows-builder-ros.js'));
});
