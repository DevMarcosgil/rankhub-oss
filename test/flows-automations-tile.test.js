// Flows "Automations" tile + CRR automation pack (2026-12-14, Claude).
// Pure tests, no DB: tile registration in BOTH shells (ROS App Library +
// App Shelf + Classic nav), the ROS-native /ros/flows route, and the
// seeded CRR workflow definitions validated against the real node catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { appById, isVisible } from '../src/ui/app-registry.js';
import { destinationOf } from '../src/ui/workspaces.js';
import { nativeCardRoute } from '../src/routes/library.js';
import { classicWorkflows } from '../src/ui/classic-nav.js';
import { MINI_APP_CATALOG, buildShelfPages } from '../src/ros/app-shelf.js';
import { mountRankHubFlows } from '../src/routes/flows-plugin.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';
import { lintWorkflowGraph } from '../src/flows/linter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_DIR = path.join(ROOT, 'data', 'flows-crr-pack');

test('tile: App Library registry has a visible Flows app opening /flows', () => {
  const app = appById('flows');
  assert.ok(app, 'registry app id "flows" exists');
  assert.equal(app.name, 'Flows');
  assert.equal(app.route, '/flows');
  assert.equal(isVisible(app), true, 'tile is not gated/hidden');
});

test('tile: ROS home is All Tools / Setup & structure (same home as CRM automation)', () => {
  const home = destinationOf(appById('flows'));
  assert.equal(home.destination, 'all-tools');
  assert.equal(home.group, 'setup');
});

test('tile: ROS native card swap points the tile at /ros/flows under the full suite', () => {
  assert.equal(nativeCardRoute(appById('flows')), '/ros/flows');
});

test('tile: Classic nav carries a Flows shortcut to /flows', () => {
  const off = classicWorkflows(new Set(), '/overview', { flowsEnabled: false });
  assert.ok(!off.some(g => g.links.some(l => l.href === '/flows')));
  const groups = classicWorkflows(new Set(), '/flows', { flowsEnabled: true });
  const links = groups.flatMap((g) => g.links);
  assert.ok(links.some((l) => l.href === '/flows' && l.label === 'Flows'), 'classic shortcut present');
});

test('tile: App Shelf catalog offers Flows, pickable into a saved shelf page', () => {
  const mini = MINI_APP_CATALOG.flows;
  assert.ok(mini, 'shelf catalog entry "flows" exists');
  assert.equal(mini.route, '/flows');
  assert.equal(mini.supports_loose_draft, false, 'flows has no loose-draft spine; declared honestly');
  const pages = buildShelfPages('roofing', [['flows']]);
  assert.equal(pages[0].apps.length, 1);
  assert.equal(pages[0].apps[0].id, 'flows');
  assert.equal(pages[0].apps[0].href, '/flows');
});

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

const SCOPE_CRR = { workspaceId: 1, projectId: 2, userId: 7, projectName: 'Acme Roofing' };

test('ros page: GET /ros/flows lists the project workflows with status and last run', async () => {
  const app = createMiniApp();
  const mounted = mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  assert.equal(mounted.mounted, true);

  const created = await app.inject({
    method: 'POST', url: '/api/flows', scope: SCOPE_CRR,
    body: {
      name: 'CRR Test Flow', status: 'draft', trigger_kind: 'manual',
      graph: { nodes: [{ id: 'n1', name: 'Start', type: 'trigger.manual', position: [0, 0], parameters: {} }], connections: {} },
    },
  });
  assert.equal(created.statusCode, 201);

  const page = await app.inject({ method: 'GET', url: '/ros/flows', scope: SCOPE_CRR });
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.ok, true);
  assert.equal(page.body.shell, 'ros');
  assert.equal(page.body.project_id, 2);
  const row = page.body.workflows.find((w) => w.name === 'CRR Test Flow');
  assert.ok(row, 'created workflow appears on the ROS page');
  assert.equal(row.status, 'draft');
  assert.equal(row.editor_href, '/flows?project=2');
  assert.ok('last_run' in row, 'row carries a last_run field (null until first run)');

  const other = await app.inject({ method: 'GET', url: '/ros/flows', scope: { workspaceId: 1, projectId: 99, userId: 7 } });
  assert.equal(other.body.workflows.length, 0, 'other projects do not leak into the list');
});

// ---- CRR automation pack -------------------------------------------------

const EXPECTED_SLUGS = [
  'crr-lead-intake',
  'crr-missed-call-followup',
  'crr-needs-bid-aging-alert',
  'crr-bid-followup-sequence',
  'crr-job-scheduled-reminders',
  'crr-job-complete-invoice-draft',
  'crr-invoice-dunning-ladder',
  'crr-paid-review-request',
  'crr-review-received-thank-you',
  'crr-morning-board-summary',
];

function loadPack() {
  const manifest = JSON.parse(fs.readFileSync(path.join(PACK_DIR, 'manifest.json'), 'utf8'));
  return manifest.workflows.map((entry) => ({
    entry,
    doc: JSON.parse(fs.readFileSync(path.join(PACK_DIR, entry.file), 'utf8')),
  }));
}

test('pack: manifest lists exactly the 10 CRR lifecycle automations for project 2', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PACK_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.project_id, 2);
  assert.equal(manifest.project_domain, 'acmeroofing.example');
  assert.deepEqual(manifest.workflows.map((w) => w.slug).sort(), [...EXPECTED_SLUGS].sort());
});

test('pack: every workflow is draft/off, uses only real catalog nodes, and lints clean', () => {
  const catalog = new Set(listNodeCatalog().map((n) => n.type));
  for (const { entry, doc } of loadPack()) {
    assert.equal(doc.status, 'draft', `${entry.slug}: ships draft`);
    assert.ok(!doc.external_live_enabled, `${entry.slug}: external_live_enabled is never set`);
    const nodes = doc.graph.nodes;
    const names = new Set(nodes.map((n) => n.name));
    assert.equal(names.size, nodes.length, `${entry.slug}: node names unique`);
    const triggers = nodes.filter((n) => n.type.startsWith('trigger.'));
    assert.equal(triggers.length, 1, `${entry.slug}: exactly one trigger node`);
    for (const node of nodes) {
      assert.ok(catalog.has(node.type), `${entry.slug}: node type ${node.type} exists in the Flows catalog`);
      assert.notEqual(node.disabled, true, `${entry.slug}: no disabled placeholder nodes`);
    }
    for (const [from, conns] of Object.entries(doc.graph.connections || {})) {
      assert.ok(names.has(from), `${entry.slug}: connection source "${from}" is a real node`);
      for (const outs of Object.values(conns)) {
        for (const group of outs) {
          for (const edge of group) assert.ok(names.has(edge.node), `${entry.slug}: edge target "${edge.node}" is a real node`);
        }
      }
    }
    const lint = lintWorkflowGraph(doc.graph);
    assert.deepEqual(lint.errors, [], `${entry.slug}: no lint errors`);
    // No live-send nodes exist in the catalog for email/SMS (drafts only), and
    // the pack must not use raw external call nodes at all.
    for (const node of nodes) {
      assert.ok(!['external.http_request', 'external.webhook_out'].includes(node.type),
        `${entry.slug}: no raw external call nodes`);
    }
  }
});

test('pack: review request says "a repair", carries the GBP link, never "roof repair"', () => {
  const { doc } = loadPack().find((p) => p.entry.slug === 'crr-paid-review-request');
  const drafts = doc.graph.nodes.filter((n) => n.type === 'external.sms_draft' || n.type === 'external.email_draft');
  assert.ok(drafts.length >= 1, 'review request is a gated draft node');
  const text = drafts.map((n) => `${n.parameters.message || ''} ${n.parameters.body || ''}`).join('\n');
  assert.ok(text.includes('a repair'), 'wording says "a repair"');
  assert.ok(text.includes('https://g.page/r/CXrFiUm6uH_7EBM/review'), 'GBP review link present');
  assert.ok(!/roof repair/i.test(text), 'never says "roof repair"');
});
