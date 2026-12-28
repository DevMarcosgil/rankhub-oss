// G-15: the three handler-only CRM tools (crm/bulk-jobs, crm/documents, crm/workflow-map)
// get proper catalog entries — discoverable in the tool catalog with a handler behind
// each, an input schema that names what the handler actually accepts, and production
// flag carriage for the two flag-gated pages (private: deploy.py FEATURES_ON;
// OSS: operator-set env), matching how every other flag tool reached the catalog. Before this lane the handlers
// dispatched but the live catalog (flags uncarried, and crm/documents never entered
// in src/ia.js at all) could not discover them — the Project 2 brief's own estimate
// provenance cites crm/documents, a key the catalog did not list.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, ensureTestDb } from './helpers.js';

// The production state this lane ships: both lane-H flags carried on (env).
process.env.CRM_BULK_JOBS = '1';
process.env.CRM_WORKFLOW_MAP = '1';

const ok = await dbAvailable();
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { toolList, toolCounts } = await import('../src/api/tools.js');
const ia = await import('../src/ia.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');

const KEYS = ['crm/bulk-jobs', 'crm/documents', 'crm/workflow-map'];

test('each of the three tools is a catalog entry with a registered handler behind it', () => {
  const list = toolList();
  for (const key of KEYS) {
    const entry = list.find((t) => t.key === key);
    assert.ok(entry, `${key} must appear in the tool catalog`);
    assert.equal(entry.toolkit, 'crm', `${key} lives in the crm toolkit`);
    assert.ok(entry.title && entry.title.length > 2, `${key} carries a title`);
    assert.ok(entry.description && entry.description.length > 40, `${key} carries a real description`);
    assert.equal(entry.handler, true, `${key} catalog entry must resolve to a handler`);
    assert.ok(getTool(key), `${key} handler is registered`);
  }
  const handlerOnly = toolCounts().handler_only;
  for (const key of KEYS) assert.ok(!handlerOnly.includes(key), `${key} must leave the handler_only delta (still: ${handlerOnly.join(', ')})`);
});

test('catalog input schemas name the parameters each handler actually accepts', () => {
  const list = toolList();
  const byKey = Object.fromEntries(KEYS.map((k) => [k, list.find((t) => t.key === k)]));
  for (const key of KEYS) {
    assert.deepEqual(byKey[key].input_schema.required, ['project'], `${key} is project-scoped in its schema`);
    assert.ok(byKey[key].input_schema.properties.project, `${key} schema carries project`);
    assert.ok(byKey[key].input_schema.properties.action, `${key} schema carries the action field its POSTs dispatch on`);
    assert.ok(byKey[key].input_schema.properties.params, `${key} schema carries the params passthrough its page fields ride`);
  }
  // The faithful parameter names live in the description an agent plans against —
  // each string below is read from the handler code, not invented.
  assert.match(byKey['crm/bulk-jobs'].description, /create-job/, 'bulk-jobs names its create action');
  assert.match(byKey['crm/bulk-jobs'].description, /workflow_id/, 'bulk-jobs names workflow_id (createJob input)');
  assert.match(byKey['crm/bulk-jobs'].description, /contact_ids/, 'bulk-jobs names contact_ids (createJob input)');
  assert.match(byKey['crm/bulk-jobs'].description, /list_id/, 'bulk-jobs names list_id (createJob input)');
  assert.match(byKey['crm/bulk-jobs'].description, /pause-job/, 'bulk-jobs names pause-job');
  assert.match(byKey['crm/bulk-jobs'].description, /job_id/, 'bulk-jobs names job_id (pause/resume/cancel input)');
  assert.match(byKey['crm/documents'].description, /create-from-template/, 'documents names create-from-template');
  assert.match(byKey['crm/documents'].description, /template_id/, 'documents names template_id');
  assert.match(byKey['crm/documents'].description, /\bq\b/, 'documents names the q search field');
  assert.match(byKey['crm/workflow-map'].description, /search/, 'workflow-map names search');
  assert.match(byKey['crm/workflow-map'].description, /linked/, 'workflow-map names the linked filter');
});

test('crm/documents is an unconditional ia entry (its handler has no flag gate)', () => {
  const found = ia.findTool('crm', 'documents');
  assert.ok(found, 'crm/documents must resolve in src/ia.js at any flag state');
  assert.equal(found.toolkit.key, 'crm');
});

test('CRM_BULK_JOBS and CRM_WORKFLOW_MAP are env-carried flags (OSS: set by the operator)', async () => {
  // OSS port note: the private repo carries these flags on through its hosted
  // deploy script (scripts/deploy.py FEATURES_ON, not part of the OSS tree).
  // Here the operator sets them in the environment; this file sets both at the
  // top, and config must read them on so the catalog lists both tools.
  const { config } = await import('../src/config.js');
  assert.equal(config.crm.bulkJobs, true, 'CRM_BULK_JOBS=1 must switch crm/bulk-jobs on in config');
  assert.equal(config.crm.workflowMap, true, 'CRM_WORKFLOW_MAP=1 must switch crm/workflow-map on in config');
});

let ws;
before(async () => { if (ok) { await ensureTestDb(); } });
after(async () => { await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'g15@example.com', password: 'longenough123', workspaceName: 'G15 WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'g15.example']);
  ws = { workspaceId, userId, projectId: p.insertId };
});

const ctxFor = (method = 'GET', query = {}) => ({
  req: { method, query, auth: { user: { id: ws.userId, role: 'owner' }, workspace: { id: ws.workspaceId } } },
  user: { id: ws.userId, role: 'owner' },
  workspace: { id: ws.workspaceId },
  project: { id: ws.projectId },
  projects: [{ id: ws.projectId }],
  input: {},
});
const call = (key, method, query) => getTool(key).handler(ctxFor(method, query));

test('crm/documents handler serves the library and creates a document', { skip: !ok }, async () => {
  const vm = await call('crm/documents');
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.extra.rows, []);
  assert.deepEqual(vm.extra.templates, []);
  const made = await call('crm/documents', 'POST', { action: 'create', title: 'Estimate notes' });
  assert.ok(made.result?.id, 'create returns the new document id');
  const again = await call('crm/documents');
  assert.equal(again.extra.rows.length, 1);
  assert.equal(again.extra.rows[0].title, 'Estimate notes');
  const found = await call('crm/documents', 'GET', { q: 'Estimate' });
  assert.equal(found.extra.rows.length, 1, 'the q search field filters the library');
  const missed = await call('crm/documents', 'GET', { q: 'no-such-doc' });
  assert.equal(missed.extra.rows.length, 0);
});

test('crm/workflow-map handler returns the map view model (flag on)', { skip: !ok }, async () => {
  const vm = await call('crm/workflow-map');
  assert.equal(vm.state, 'empty', 'no workflows yet is the honest empty state, not the flag-off 404');
  assert.ok(vm.extra.map, 'the map rides along');
  assert.equal(vm.extra.map.total, 0);
});

test('crm/bulk-jobs handler lists jobs and surfaces create validation (flag on)', { skip: !ok }, async () => {
  const vm = await call('crm/bulk-jobs');
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.extra.jobs, []);
  assert.equal(vm.kpis.length, 4);
  const bad = await call('crm/bulk-jobs', 'POST', { action: 'create-job', workflow_id: '1' });
  assert.equal(bad.statusCode, 400, 'create-job with no contacts is a 400 from the store, not a dispatch failure');
  assert.match(bad.error, /smart list or at least one contact/);
});
