// G-18 flag off (OFFLINE_FIELD unset in this process): the offline mode is exactly the legacy
// BQ-21 surface — money writes are refused by the replay endpoint, the snapshot and conflict
// routes 404, and no sync events are written. Legacy note replay still works.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); assert.equal(config.field.offlineField, false, 'flag must start off in this process'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('G-18 flag off: snapshot/conflicts 404, money replay refused as legacy, note replay unchanged, no sync events', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS g18 off' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'g18off.example']);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const job = await must('board', { action: 'create', customer_name: 'G18 Off Co', address: '9 Test Way' });

  assert.equal((await b.get(`/field/offline/snapshot?project=${projectId}`)).statusCode, 404);
  assert.equal((await b.get(`/field/offline/conflicts?project=${projectId}`)).statusCode, 404);

  const replay = (payload) => b.request({ method: 'POST', url: `/field/offline/replay?project=${projectId}`, payload: JSON.stringify(payload), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  const money = await replay({ idem_key: 'off-g18off-money1', tool: 'job', action: 'add-cost', project: String(projectId), base_revision: 1, fields: { job_id: String(job.id), materials: '300' } });
  assert.equal(money.statusCode, 400, 'legacy action set refuses money writes with the flag off');
  const note = await replay({ idem_key: 'off-g18off-note01', tool: 'job', action: 'add-note', project: String(projectId), fields: { job_id: String(job.id), said: 'legacy still works' } });
  assert.equal(note.statusCode, 200, note.body);
  const ev = await one('SELECT COUNT(*) AS n FROM field_offline_sync_events WHERE workspace_id=?', [workspaceId]).catch(() => null);
  assert.ok(ev == null || Number(ev.n) === 0, 'no sync events are written with the flag off (table may not even exist pre-deploy)');
});
