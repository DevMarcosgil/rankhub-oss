// GHL parity W7.2 (GHL-333, database): Bulk SMS results show delivered and failed counts read from the carrier status of each
// text the batch made. Flag CRM_BULK_SMS_RESULTS (config.crm.bulkSmsResults), default off: with the flag off the JSON is main's.
// Isolation: another workspace and another project of the same workspace see none of these counts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const bulk = await import('../src/crm/bulk-sms.js');

let app;
const saved = config.crm.bulkSmsResults;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.bulkSmsResults = saved; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.bulkSmsResults = false; await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, must, scope: { workspaceId, projectId, userId } };
}

// A batch of three contacts, released now. Each text becomes a draft with a message row (SMS sending is off on this server).
async function batchOf(t, names) {
  const cs = [];
  for (const [i, n] of names.entries()) cs.push(await t.must('contacts', { action: 'create', name: n, phone: `859-555-02${i}0`, email: `${n.toLowerCase()}@example.com` }));
  const run = await t.must('bulk-sms', { action: 'create-run', name: 'Storm', body: 'Checking in.', contact_ids: cs.map((c) => c.id), batch_size: '50', interval_minutes: '10' });
  await bulk.processDue(t.workspaceId, { now: Date.now() + 60000 });
  return { run, cs };
}
// Carrier reports for the batch's messages, as messageStatus would write them: one delivered, one failed, one with no report yet.
async function reportCarrier(t, runId) {
  const rows = await q('SELECT i.id, i.message_id FROM crm_bulk_sms_items i WHERE i.run_id=? AND i.workspace_id=? AND i.message_id IS NOT NULL ORDER BY i.id', [runId, t.workspaceId]);
  await q("UPDATE crm_messages SET status='sent', provider_response='delivered' WHERE id=? AND workspace_id=?", [rows[0].message_id, t.workspaceId]);
  await q("UPDATE crm_messages SET status='failed', delivery_error='Carrier undelivered (error 30003)' WHERE id=? AND workspace_id=?", [rows[1].message_id, t.workspaceId]);
  return rows.length;
}

test('GHL-333 off: the batch list and the batch items carry no carrier keys (same JSON as main)', async () => {
  const t = await tenant('w72res-off@example.com');
  await batchOf(t, ['Ann', 'Bo', 'Cy']);
  const r = await t.read('bulk-sms');
  assert.equal(r.extra.carrier, undefined);
  assert.equal('delivered' in r.extra.runs[0], false);
  assert.equal('failed' in r.extra.runs[0], false);
  const v = await t.read('bulk-sms', `&batch=${r.extra.runs[0].id}`);
  assert.equal(v.extra.items.length, 3);
  assert.equal('carrier' in v.extra.items[0], false);
});

test('GHL-333 on: delivered and failed counts per batch come from the carrier status of its texts', async () => {
  config.crm.bulkSmsResults = true;
  const t = await tenant('w72res-on@example.com');
  const { run } = await batchOf(t, ['Ann', 'Bo', 'Cy']);
  assert.equal(await reportCarrier(t, run.id), 3);
  const r = await t.read('bulk-sms');
  assert.equal(r.extra.carrier, true);
  const row = r.extra.runs.find((x) => Number(x.id) === Number(run.id));
  assert.equal(row.delivered, 1);
  assert.equal(row.failed, 1);
  const v = await t.read('bulk-sms', `&batch=${run.id}`);
  const results = v.extra.items.map((i) => i.carrier).sort();
  assert.deepEqual(results, ['', 'delivered', 'failed'].sort(), 'one with no report yet stays empty, not zero-filled');
  const failed = v.extra.items.find((i) => i.carrier === 'failed');
  assert.equal(failed.delivery_error, 'Carrier undelivered (error 30003)');
});

test('GHL-333 on: a batch with no carrier reports shows nothing (no invented zero rate)', async () => {
  config.crm.bulkSmsResults = true;
  const t = await tenant('w72res-none@example.com');
  const { run } = await batchOf(t, ['Di', 'Ed']);
  const r = await t.read('bulk-sms');
  const row = r.extra.runs.find((x) => Number(x.id) === Number(run.id));
  assert.equal(row.delivered, 0);
  assert.equal(row.failed, 0);
  const v = await t.read('bulk-sms', `&batch=${run.id}`);
  assert.ok(v.extra.items.every((i) => i.carrier === ''));
});

test('GHL-333 on: another workspace and another project of the same workspace see none of these counts', async () => {
  config.crm.bulkSmsResults = true;
  const a = await tenant('w72res-a@example.com');
  const { run } = await batchOf(a, ['Fay', 'Gus', 'Hal']);
  await reportCarrier(a, run.id);
  const other = await tenant('w72res-b@example.com');
  assert.equal((await other.read('bulk-sms')).extra.runs.length, 0);
  // Same workspace, second project: the batch belongs to project one only.
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId);
  const elsewhere = await bulk.runDelivery({ workspaceId: a.workspaceId, projectId: p2, userId: a.userId }, [Number(run.id)]);
  assert.equal(elsewhere.size, 0, 'a count from another project is never returned');
  const direct = await bulk.runDelivery(a.scope, [Number(run.id)]);
  assert.equal(direct.get(Number(run.id)).delivered, 1);
});
