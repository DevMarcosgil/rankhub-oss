// Phase 6.2 (2026-12-24) — Developer keys: the project allowlist (G2) +
// per-write attribution. Proofs, REST ⇄ MCP, against the full app:
//   (a) a project-confined key reads/writes its allowed project and is
//       REFUSED on another project with the unknown-project refusal — both
//       directions (read + write), both transports. The Dec 24 capability
//       audit's exact scenario (a sandbox key reading production Project 2's
//       brief) must now fail;
//   (b) an unconfined key (no project: entries) behaves exactly as today —
//       the key #16 regression shape;
//   (c) refusals land in the hash-chained work log under the confined key's
//       identity, with the automatic stamps: actor key_id, via (mcp|rest)
//       and session_label — derived server-side, never caller-supplied
//       identity;
//   (d) factory writes carry their work-item id into the work log's result
//       state (the factory records themselves are the app's own schema —
//       6.1's no-fork rule — so the stamp lives in the log);
//   (e) the 6.1 receipt-parity proofs still hold (MCP brief → REST write
//       and REST brief → MCP write);
//   (f) the allowlist is settable where keys are managed: composeKeyScopes /
//       updateKeyHarness / listKeys, and narrowing a live key confines it.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase62-keys.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase62-lab-only';

// The factory store fixture (DDL verbatim from the 6.1 suite).
const DDL = `
CREATE TABLE ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, pitch TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'explore', notes TEXT NOT NULL DEFAULT '', campaign_id INTEGER,
  sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, content TEXT NOT NULL,
  idea_id INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', sort INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);`;
function fixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory62-fixture-'));
  const file = path.join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(DDL);
  db.close();
  return file;
}
process.env.FACTORY_DB_PATH = fixtureDb();

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const W = await import('../src/harness/worklog.js');
const P = await import('../src/harness/policy.js');

// ---------------- pure: the scopes-JSON convention ----------------

test('phase62 pure: project: entries parse, compose, and gate', () => {
  const p = K.parseKeyScopes(['read', 'run', 'project:22', 'project:7', 'project:22']);
  assert.deepEqual(p.projects, [7, 22], 'project entries parse to a sorted unique id list');
  assert.equal(K.parseKeyScopes(['read', 'run']).projects, null, 'no project entries = no confinement (null, not empty)');
  assert.equal(K.parseKeyScopes(null).projects, null);
  assert.equal(K.keyAllowsProject(['read', 'project:22'], 22), true);
  assert.equal(K.keyAllowsProject(['read', 'project:22'], 2), false);
  assert.equal(K.keyAllowsProject(['read'], 2), true, 'an unconfined key touches every project, as today');
  assert.equal(K.keyAllowsProject(null, 2), true);

  const composed = K.composeKeyScopes({ scopes: ['read', 'run'], toolkits: ['harness'], projects: [22] });
  assert.ok(composed.includes('project:22'));
  const kept = K.composeKeyScopes({ existing: ['read', 'project:22', 'role:dev'], label: 'x' });
  assert.ok(kept.includes('project:22'), 'projects are preserved when the param is not passed');
  const cleared = K.composeKeyScopes({ existing: ['read', 'project:22'], projects: null });
  assert.ok(!cleared.some((s) => String(s).startsWith('project:')), 'projects:null clears confinement');
  const replaced = K.composeKeyScopes({ existing: ['read', 'project:22'], projects: [9, 9, 3] });
  assert.deepEqual(K.parseKeyScopes(replaced).projects, [3, 9], 'projects replace wholesale, deduped');
  assert.throws(() => K.composeKeyScopes({ scopes: ['read'], projects: [0] }), /project/i, 'project id 0 is refused');
  assert.throws(() => K.composeKeyScopes({ scopes: ['read'], projects: [-2] }), /project/i);
  assert.throws(() => K.composeKeyScopes({ scopes: ['read'], projects: ['x'] }), /project/i, 'non-numeric project ids are refused');

  // The test-run classification: executing a draft is a bounded Tier 2 write;
  // activation stays Tier 3, never delegable.
  assert.equal(P.classifyCall({ tool: 'harness/custom-tools', action: 'test-run', run: true }).tier, 2);
  assert.equal(P.classifyCall({ tool: 'harness/custom-tools', action: 'activate', run: true }).tier, 3);
});

// ---------------- the app-level proofs ----------------

test('phase62: confined key refused cross-project on both transports; unconfined key unchanged; stamps land', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p62@example.com', password: 'longenough123', workspaceName: 'Phase62 test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox62.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod62.example')", [workspaceId])).insertId);

  const confinedScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps', 'crm'], projects: [sandbox] });
  const confined = await K.createKey({ workspaceId, userId, name: 'p62-dev', scopes: confinedScopes, maxSpendUsdMonth: 5 });
  const openScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps', 'crm'] });
  const open = await K.createKey({ workspaceId, userId, name: 'p62-open', scopes: openScopes, maxSpendUsdMonth: 50 });
  const HC = { authorization: 'Bearer ' + confined.raw };
  const HO = { authorization: 'Bearer ' + open.raw };

  const rest = (url, payload, headers = HC) => app.inject({ method: 'POST', url, headers, payload });
  const rpc = async (method, params, headers = HC) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(r.statusCode, 200);
    return r.json().result;
  };
  const mcpCall = async (name, args, headers = HC) => {
    const result = await rpc('tools/call', { name, arguments: args }, headers);
    const text = result.content?.[0]?.text || '';
    let body = null;
    try { body = JSON.parse(text); } catch { body = { text }; }
    return { isError: result.isError === true, body };
  };

  // ---- (a) the audit scenario: confined key reads the PRODUCTION brief ---
  const restDenied = await rest('/api/v1/tools/harness/brief', { project: prod, session: 'p62-a' });
  assert.equal(restDenied.statusCode, 404, restDenied.body.slice(0, 300));
  assert.equal(restDenied.json().error, 'unknown_project', 'REST: the confined key gets the unknown-project refusal, not a confinement leak');

  const mcpDenied = await mcpCall('run_tool', { tool: 'harness/brief', args: { project: prod, session: 'p62-a' } });
  assert.equal(mcpDenied.body.error, 'unknown_project', 'MCP: same refusal, same shape');

  // The allowed project works on both transports.
  const restBrief = await rest('/api/v1/tools/harness/brief', { project: sandbox, session: 'p62-a' });
  assert.equal(restBrief.statusCode, 200, restBrief.body.slice(0, 300));
  const receipt = restBrief.json().brief_receipt;
  assert.ok(receipt, 'sandbox brief issues a receipt');
  const mcpBrief = await mcpCall('run_tool', { tool: 'harness/brief', args: { project: sandbox, session: 'p62-b' } });
  assert.equal(mcpBrief.isError, false, JSON.stringify(mcpBrief.body).slice(0, 300));
  assert.ok(mcpBrief.body.brief_receipt, 'MCP sandbox brief issues a receipt');

  // Writes: allowed project lands; the production project refuses.
  const wrote = await rest('/api/v1/tools/harness/memory-update', {
    project: sandbox, run: true, session: 'p62-a', brief_receipt: receipt, request_id: 'p62-note-1',
    title: 'P62 sandbox note', body_md: 'written by the confined key in its sandbox',
  });
  assert.equal(wrote.statusCode, 200, wrote.body.slice(0, 300));
  assert.equal(wrote.json().state, 'ok');

  const writeDenied = await rest('/api/v1/tools/harness/memory-update', {
    project: prod, run: true, session: 'p62-a', brief_receipt: receipt, request_id: 'p62-note-2',
    title: 'P62 prod note', body_md: 'must never land',
  });
  assert.equal(writeDenied.statusCode, 404, writeDenied.body.slice(0, 300));
  assert.equal(writeDenied.json().error, 'unknown_project');

  const mcpWriteDenied = await mcpCall('run_tool', {
    tool: 'harness/memory-update', run: true,
    args: { project: prod, session: 'p62-b', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'p62-note-3', title: 'P62 prod note', body_md: 'must never land' },
  });
  assert.equal(mcpWriteDenied.body.error, 'unknown_project', 'MCP write to the production project refuses identically');

  // (The /api/v1/projects list + read-by-id confinement proofs live in
  // harness.phase62-v1.db.test.js: under the strict runtime those two routes
  // are not agent routes at all — the preHandler answers unknown_route for
  // ANY key, confined or not, exactly as the Dec 24 audit found. The v1
  // confinement is proven in the non-strict key mode those routes serve.)

  // ---- (b) the unconfined key behaves exactly as today -------------------
  const openProd = await rest('/api/v1/tools/harness/brief', { project: prod, session: 'p62-open' }, HO);
  assert.equal(openProd.statusCode, 200, openProd.body.slice(0, 300));
  assert.ok(openProd.json().brief_receipt, 'the unconfined key still reads the production brief (key #16 regression shape)');

  // ---- (e) receipt parity still holds ------------------------------------
  // MCP-issued receipt spent on a REST write (the audit's original failure).
  const crossWrote = await rest('/api/v1/tools/harness/memory-update', {
    project: sandbox, run: true, session: 'p62-b', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'p62-note-4',
    title: 'P62 cross note', body_md: 'receipt issued on MCP, spent on REST',
  });
  assert.equal(crossWrote.statusCode, 200, crossWrote.body.slice(0, 300));
  // REST-issued receipt spent on an MCP write.
  const mcpWrote = await mcpCall('run_tool', {
    tool: 'harness/memory-update', run: true,
    args: { project: sandbox, session: 'p62-a', brief_receipt: receipt, request_id: 'p62-note-5', title: 'P62 cross note 2', body_md: 'receipt issued on REST, spent on MCP' },
  });
  assert.equal(mcpWrote.isError, false, JSON.stringify(mcpWrote.body).slice(0, 300));

  // ---- (d) factory writes stamp their work-item id into the work log -----
  const madeSpec = await rest('/api/v1/tools/apps/factory', {
    project: sandbox, action: 'createspec', run: true, session: 'p62-a', brief_receipt: receipt,
    request_id: 'p62-spec-1', title: 'P62 spec', content: 'confined factory write',
  });
  assert.equal(madeSpec.statusCode, 200, madeSpec.body.slice(0, 300));
  const specId = madeSpec.json().spec.id;
  const madeItem = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: { project: sandbox, action: 'createitem', session: 'p62-b', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'p62-item-1', kind: 'phase', title: 'P62 item' },
  });
  assert.equal(madeItem.isError, false, JSON.stringify(madeItem.body).slice(0, 300));
  const itemId = madeItem.body.item.id;

  // ---- (c) the work log carries the refusals + the automatic stamps ------
  const entries = await W.listEntries(workspaceId, { limit: 200 });
  const refusals = entries.filter((e) => e.state === 'refused' && e.actor?.key_id === confined.id);
  const restRefusal = refusals.find((e) => e.tool === 'harness/brief' && e.actor?.via === 'rest');
  const mcpRefusal = refusals.find((e) => e.tool === 'harness/brief' && e.actor?.via === 'mcp');
  assert.ok(restRefusal, 'the REST cross-project refusal is in the work log, stamped via=rest');
  assert.ok(mcpRefusal, 'the MCP cross-project refusal is in the work log, stamped via=mcp');
  assert.equal(restRefusal.actor.session_label, 'p62-a', 'the session label is stamped from the call, automatically');
  const noteEntry = entries.find((e) => e.tool === 'harness/memory-update' && e.state === 'written' && e.actor?.key_id === confined.id && e.session_label === 'p62-a' && e.actor?.via === 'rest');
  assert.ok(noteEntry, 'the confined REST write is logged under the key, stamped via=rest + its session label');
  const specEntry = entries.find((e) => e.tool === 'apps/factory' && e.state === 'written' && e.actor?.key_id === confined.id && e.actor?.via === 'rest');
  assert.ok(specEntry, 'the factory write is logged');
  assert.deepEqual(specEntry.result_state?.work_item, { kind: 'spec', id: specId }, 'the factory work-item id rides the work-log record');
  const itemEntry = entries.find((e) => e.tool === 'apps/factory' && e.actor?.via === 'mcp' && e.result_state?.work_item?.kind === 'item');
  assert.ok(itemEntry, 'the MCP factory write is logged with via=mcp');
  assert.equal(itemEntry.result_state.work_item.id, itemId);

  // ---- (f) narrowing a live key confines it -------------------------------
  const rows = await K.listKeys(workspaceId);
  const openRow = rows.find((r) => Number(r.id) === open.id);
  assert.equal(openRow.harness.projects, null, 'the key list shows no confinement for the open key');
  const confinedRow = rows.find((r) => Number(r.id) === confined.id);
  assert.deepEqual(confinedRow.harness.projects, [sandbox], 'the key list shows the confinement');
  const updated = await K.updateKeyHarness(workspaceId, open.id, { projects: [sandbox] });
  assert.ok(updated, 'the harness update lands');
  assert.deepEqual(K.parseKeyScopes(updated.scopes).projects, [sandbox]);
  const nowDenied = await rest('/api/v1/tools/harness/brief', { project: prod, session: 'p62-open2' }, HO);
  assert.equal(nowDenied.statusCode, 404, 'after narrowing, the once-open key is refused cross-project');
  assert.equal(nowDenied.json().error, 'unknown_project');
  const stillOk = await rest('/api/v1/tools/harness/brief', { project: sandbox, session: 'p62-open2' }, HO);
  assert.equal(stillOk.statusCode, 200, 'and its allowed project still works');
  // Another workspace cannot narrow this key.
  const { workspaceId: ws2 } = await createWorkspaceWithOwner({ email: 'p62-other@example.com', password: 'longenough123', workspaceName: 'Other', plan: 'agency' });
  assert.equal(await K.updateKeyHarness(ws2, open.id, { projects: [1] }), null);
  const projCount = await one('SELECT COUNT(*) AS c FROM projects WHERE workspace_id = ?', [workspaceId]);
  assert.equal(Number(projCount.c), 2, 'no projects were created or destroyed by any of this');
});
