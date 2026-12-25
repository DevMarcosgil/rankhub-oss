// test/harness-coverage.pure.test.js — harness coverage conformance (no database).
//
// The manifest (test/harness-coverage-manifest.json) is the source-generated map of every
// product feature to its agent surface: REST catalog tools (src/ia.js), named MCP tools
// (src/api/mcp-tools.js) and /api/v1 routes. This suite is the anti-regression gate for the
// Dec 19, 2026 coverage audit: a feature that ships without an agent surface — or a tool
// that ships without a manifest entry — fails here instead of being found by the owner.
//
// Static side only: registries are enumerated with every config flag on (the superset),
// exactly as the audit's enumeration did. Production flag state is a deployment fact, not
// a coverage fact; flag-off families are recorded in the manifest, not deleted from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const cfgText = fs.readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
for (const m of cfgText.matchAll(/env\.([A-Z][A-Z0-9_]*)\s*===\s*'1'/g)) process.env[m[1]] = '1';

const manifest = JSON.parse(fs.readFileSync(new URL('./harness-coverage-manifest.json', import.meta.url), 'utf8'));
const ia = await import('../src/ia.js');
const mt = await import('../src/api/mcp-tools.js');
const { canUseNotes } = await import('../src/routes/notes.js');

const catalogKeys = new Set(ia.allTools().map((t) => ia.canonicalKey(`${t.toolkit}/${t.slug}`)));
const mcpNames = new Set(mt.visibleTools(() => true).map((t) => t.name));
const apiSource = fs.readdirSync(new URL('../src/api/', import.meta.url))
  .filter((f) => f.endsWith('.js'))
  .map((f) => fs.readFileSync(new URL(`../src/api/${f}`, import.meta.url), 'utf8'))
  .join('\n');

test('manifest: every feature carries a verdict, and non-covered verdicts carry a reason', () => {
  assert.ok(manifest.features.length >= 34, `expected at least the 34 audited features, got ${manifest.features.length}`);
  for (const f of manifest.features) {
    assert.ok(['covered', 'composed', 'excluded', 'not-live', 'flag-off'].includes(f.verdict), `${f.id}: unknown verdict ${f.verdict}`);
    if (f.verdict !== 'covered') assert.ok(f.reason && f.reason.length > 20, `${f.id}: ${f.verdict} without a recorded reason`);
    if (f.verdict === 'covered') {
      assert.ok(f.catalog.length + f.mcp.length + (f.rest || []).length >= 1, `${f.id}: covered but names no agent surface`);
    }
  }
});

test('coverage: every catalog tool named in the manifest exists in the ia registry', () => {
  for (const f of manifest.features) {
    for (const key of f.catalog) assert.ok(catalogKeys.has(ia.canonicalKey(key)), `${f.id}: catalog tool ${key} is not in src/ia.js`);
  }
});

test('coverage: the manifest catalog assignment is exact — no ia tool is unaccounted for', () => {
  const assigned = new Set();
  for (const f of manifest.features) for (const key of f.catalog) assigned.add(ia.canonicalKey(key));
  const missing = [...catalogKeys].filter((k) => !assigned.has(k));
  const extra = [...assigned].filter((k) => !catalogKeys.has(k));
  assert.deepEqual(missing, [], `ia tools with no feature in the manifest: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `manifest names ia tools that do not exist: ${extra.join(', ')}`);
});

test('coverage: every MCP tool named in the manifest exists in the MCP registry', () => {
  for (const f of manifest.features) {
    for (const name of f.mcp) assert.ok(mcpNames.has(name), `${f.id}: MCP tool ${name} is not registered in src/api/mcp-tools.js`);
  }
});

test('coverage: the manifest MCP assignment is exact — no MCP tool is unaccounted for', () => {
  const assigned = new Set();
  for (const f of manifest.features) for (const name of f.mcp) assigned.add(name);
  for (const e of manifest.mcpExtras) assigned.add(e.name);
  const missing = [...mcpNames].filter((n) => !assigned.has(n));
  const extra = [...assigned].filter((n) => !mcpNames.has(n));
  assert.deepEqual(missing, [], `MCP tools with no feature in the manifest: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `manifest names MCP tools that do not exist: ${extra.join(', ')}`);
});

test('coverage: every REST route named in the manifest is registered in src/api', () => {
  for (const f of manifest.features) {
    for (const route of f.rest || []) {
      const template = route.split(' ').slice(1).join(' ').replace(':id', ':id').replace(':flowId', ':flowId');
      assert.ok(apiSource.includes(template), `${f.id}: route ${route} not found in src/api/*.js`);
    }
  }
});

test('notes boundary: the personal notebook refuses API keys by design', () => {
  const ws = { plan: 'internal', id: 1 };
  assert.equal(canUseNotes({ kind: 'api-key', workspace: ws, user: { id: 1 } }), false, 'an API key must never inherit the private notebook');
  assert.equal(canUseNotes({ kind: 'session', workspace: ws, user: { id: 1 } }), true, 'a direct owner session is the one allowed caller');
  assert.equal(canUseNotes({ kind: 'session', workspace: { plan: 'pro', id: 1 }, user: { id: 1 } }), false);
  assert.equal(canUseNotes({ kind: 'session', workspace: ws, user: { id: 1 }, support: true }), false, 'support visits are refused too');
});

test('scorecard: owner_scorecard is a read and maps to the v1 scorecard route', () => {
  const tool = mt.visibleTools(() => true).find((t) => t.name === 'owner_scorecard');
  assert.ok(tool, 'owner_scorecard is registered');
  assert.equal(tool.annotations?.readOnlyHint, true);
  const rest = mt.toRestCall('owner_scorecard', { project: 22 });
  assert.equal(rest?.method, 'GET');
  assert.match(rest?.path || '', /\/api\/v1\/projects\/22\/scorecard/);
});

test('flows: list/get are reads; save_draft is a confirm-gated write to the draft route', () => {
  const list = mt.toRestCall('flows_list', { project: 22 });
  assert.equal(list?.method, 'GET');
  assert.match(list?.path || '', /\/api\/v1\/projects\/22\/flows/);
  const get = mt.toRestCall('flows_get', { project: 22, flow_id: 7 });
  assert.equal(get?.method, 'GET');
  assert.match(get?.path || '', /\/api\/v1\/projects\/22\/flows\/7/);
  const refused = mt.toRestCall('flows_save_draft', { project: 22, flow_id: 7, name: 'x' });
  assert.ok(refused?.local, 'flows_save_draft without confirm=true must be refused locally, never sent');
  const ok = mt.toRestCall('flows_save_draft', { project: 22, flow_id: 7, confirm: true, name: 'x' });
  assert.equal(ok?.method, 'POST');
  assert.match(ok?.path || '', /\/api\/v1\/projects\/22\/flows\/7\/draft/);
});
