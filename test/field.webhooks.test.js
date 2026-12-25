// test/field.webhooks.test.js — field webhooks (r6 photoai, 2026-10-05; migration 090 field_webhooks + 116 deliveries).
// Covers: owner-only management (store + page), the SSRF guard (private, loopback, link-local/metadata, resolve-then-
// connect), events queued after commit from the photo store (photo.created, photo.tagged, comment.created,
// report.final), the HMAC-SHA256 X-RankHub-Signature, and retries with backoff plus the delivery log. Fixture names fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const reports = await import('../src/field/photo-reports.js');
const hooks = await import('../src/field/webhooks.js');
const crmHooks = await import('../src/crm/webhooks.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: 'WS hooks' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'hooks.example']);
  return { scope: { workspaceId, projectId: p.insertId, userId }, pid: p.insertId, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  return { scope: { ...t.scope, userId: r.insertId }, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.scope.workspaceId)}` }) };
}
const queued = () => q("SELECT * FROM jobs WHERE type='field_webhook_deliver' ORDER BY id");
const payloadOf = j => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload);
const jobOf = row => ({ ...row, payload: payloadOf(row) });

test('only the owner manages webhooks; a member gets 403 from the store and from the page', async () => {
  const t = await tenant();
  const m = await member(t, 'crew@example.com');
  await assert.rejects(hooks.createWebhook(m.scope, { url: 'https://hooks.example.com/x' }), e => e.statusCode === 403);
  await assert.rejects(hooks.listWebhooks(m.scope), e => e.statusCode === 403);
  const page = await m.b.get(`/field/webhooks?project=${t.pid}&format=json`);
  assert.equal(page.statusCode, 403, page.body);
  const own = await t.b.get(`/field/webhooks?project=${t.pid}`);
  assert.equal(own.statusCode, 200, own.body);
  assert.match(own.body, /X-RankHub-Signature/);
  const add = await t.b.post('/field/webhooks', { project: String(t.pid), action: 'add-webhook', name: 'Sheet', url: 'https://hooks.example.com/rh', events: ['photo.created', 'report.final'] });
  assert.equal(add.statusCode, 200, add.body);
  const [h] = await hooks.listWebhooks(t.scope);
  assert.equal(h.name, 'Sheet'); assert.deepEqual(h.events, ['photo.created', 'report.final']); assert.equal(h.active, true);
  assert.match(h.secret, /^[0-9a-f]{64}$/);
  const rotated = await hooks.setWebhook(t.scope, { id: h.id, rotate: 1 });
  assert.notEqual(rotated.secret, h.secret);
  const paused = await hooks.setWebhook(t.scope, { id: h.id, active: '0' });
  assert.equal(paused.active, false);
  const other = await tenant('owner-b@example.com');
  await assert.rejects(hooks.setWebhook(other.scope, { id: h.id, active: '1' }), e => e.statusCode === 404, 'tenant-scoped');
});

test('SSRF guard: private, loopback, link-local/metadata and local names are refused when saved and when delivered (must-fail fixtures)', async () => {
  const t = await tenant();
  for (const url of ['http://127.0.0.1/x', 'http://10.0.0.5/x', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/x', 'http://[fd00:ec2::254]/x', 'http://localhost:8080/x', 'http://box.internal/x', 'ftp://hooks.example.com/x', 'https://user:pw@hooks.example.com/x']) {
    await assert.rejects(hooks.createWebhook(t.scope, { url }), e => e.statusCode === 400, url);
  }
  // A public-looking name that resolves to the metadata address is refused at delivery (resolve, then check).
  const metadata = async () => [{ address: '169.254.169.254', family: 4 }];
  const r = await crmHooks.postSigned({ url: 'https://rebind.example.com/hook', secret: 's', body: '{}', lookup: metadata });
  assert.equal(r.ok, false); assert.match(r.error, /private or reserved/);
  const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }];
  assert.equal((await crmHooks.postSigned({ url: 'https://mixed.example.com/hook', secret: 's', body: '{}', lookup: mixed })).ok, false, 'one private answer is enough to refuse');
});

test('photo store events queue signed deliveries after commit, only to active webhooks that listen for them', async () => {
  const t = await tenant();
  const all = await hooks.createWebhook(t.scope, { name: 'All', url: 'https://all.example.com/h' });
  const onlyReports = await hooks.createWebhook(t.scope, { name: 'Reports', url: 'https://reports.example.com/h', events: ['report.final'] });
  const off = await hooks.createWebhook(t.scope, { name: 'Off', url: 'https://off.example.com/h' });
  await hooks.setWebhook(t.scope, { id: off.id, active: '0' });
  const job = await field.createJobTx(t.scope, { customer_name: 'Zinnia Zelda' });
  const ph = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'before', thumb: JPEG, caption: 'Front slope', lat: '37.7', lng: '-84.3' });
  let jobs = await queued();
  assert.equal(jobs.length, 1, 'photo.created -> the all-events webhook only');
  let p = payloadOf(jobs[0]);
  assert.equal(p.webhookId, all.id); assert.equal(p.event, 'photo.created'); assert.equal(p.attempt, 1);
  const body = JSON.parse(p.body);
  assert.equal(body.event, 'photo.created'); assert.equal(body.id, p.key); assert.equal(body.data.photo.id, ph.id); assert.equal(body.data.photo.caption, 'Front slope');
  assert.equal(body.data.photo.lat, undefined, 'no GPS in webhook bodies');
  const tag = await photos.upsertTag(t.scope, { name: 'Roof' });
  await photos.tagPhotos(t.scope, { ids: [ph.id], tag_ids: [tag.id] });
  await photos.tagPhotos(t.scope, { ids: [ph.id], tag_ids: [tag.id], remove: true }); // untag: no event
  await photos.addComment(t.scope, { photo_id: ph.id, body: 'Check the flashing' });
  const rep = await reports.createReport(t.scope, { job_id: job.id, kind: 'photo_report', title: 'Close-out', photo_ids: [ph.id] });
  await reports.finalizeReport(t.scope, { id: rep.id });
  await reports.finalizeReport(t.scope, { id: rep.id }); // already final: no second event
  jobs = await queued();
  const events = jobs.map(j => `${payloadOf(j).event}->${payloadOf(j).webhookId}`);
  assert.deepEqual(events, [`photo.created->${all.id}`, `photo.tagged->${all.id}`, `comment.created->${all.id}`, `report.final->${all.id}`, `report.final->${onlyReports.id}`]);
  const fin = JSON.parse(payloadOf(jobs[3]).body);
  assert.match(fin.data.report.public_url, /^http:\/\/localhost:3000\/r\/[a-f0-9]{32}$/);
  // A failing emit never breaks the user's write: a bad event name is ignored, a broken queue only logs.
  assert.equal(await hooks.emitFieldEvent(t.scope, 'photo.deleted', {}), 0);
});

test('delivery: signed body, ok logs once; failures retry with 1/5/25 minute backoff, the 4th failure is final; paused is skipped', async () => {
  const t = await tenant();
  const h = await hooks.createWebhook(t.scope, { name: 'Recv', url: 'https://recv.example.com/h' });
  await hooks.emitFieldEvent(t.scope, 'photo.created', { photo: { id: 1 } });
  const job = jobOf((await queued())[0]);
  const seen = [];
  const good = async (req) => { seen.push(req); return { ok: true, statusCode: 204, ms: 12 }; };
  const out = await hooks.deliver(job, { post: good });
  assert.deepEqual(out, { done: true, result: { ok: true, attempt: 1, statusCode: 204 } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://recv.example.com/h'); assert.equal(seen[0].event, 'photo.created');
  // The receiver can verify the body with the secret; a tampered body fails (must-fail fixture).
  const sig = crmHooks.signBody(h.secret, seen[0].body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(sig, `sha256=${crypto.createHmac('sha256', h.secret).update(seen[0].body).digest('hex')}`);
  assert.equal(crmHooks.verifySignature(h.secret, seen[0].body, sig), true);
  assert.equal(crmHooks.verifySignature(h.secret, seen[0].body.replace('photo.created', 'photo.tagged'), sig), false);
  // Failures: attempts 1..3 requeue with a later run time, attempt 4 is final.
  const bad = async () => ({ ok: false, statusCode: 500, ms: 30, error: 'HTTP 500' });
  let cur = job; const waits = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await hooks.deliver({ ...cur, payload: { ...cur.payload, key: 'fw_retry', attempt } }, { post: bad });
    if (attempt < 4) { assert.equal(r.done, false); assert.equal(r.payload.attempt, attempt + 1); waits.push(Math.round((new Date(`${r.next.replace(" ", "T")}Z`).getTime() - Date.now()) / 60000)); }
    else assert.deepEqual(r, { done: true, result: { ok: false, attempt: 4, statusCode: 500 } });
  }
  assert.deepEqual(waits, [1, 5, 25]);
  const log = await hooks.recentDeliveries(t.scope);
  assert.deepEqual(log.filter(d => d.delivery_key === 'fw_retry').map(d => d.status).reverse(), ['retrying', 'retrying', 'retrying', 'failed']);
  assert.equal(log.filter(d => d.status === 'ok').length, 1);
  // Re-running the same attempt never logs it twice (unique delivery_key + attempt).
  await hooks.deliver({ ...cur, payload: { ...cur.payload, key: 'fw_retry', attempt: 4 } }, { post: bad });
  assert.equal((await one("SELECT COUNT(*) AS n FROM field_webhook_deliveries WHERE delivery_key='fw_retry'")).n, 4);
  await hooks.setWebhook(t.scope, { id: h.id, active: '0' });
  const skipped = await hooks.deliver({ ...job, payload: { ...job.payload, key: 'fw_paused' } }, { post: async () => { throw new Error('must not post'); } });
  assert.deepEqual(skipped, { done: true, result: { skipped: true } });
  const page = await t.b.get(`/field/webhooks?project=${t.pid}&format=json`);
  assert.equal(page.statusCode, 200);
  const vm = page.json();
  assert.ok(vm.extra.deliveries.some(d => d.status === 'skipped'));
});

test('Send test queues a ping to that webhook only', async () => {
  const t = await tenant();
  const a = await hooks.createWebhook(t.scope, { url: 'https://a.example.com/h', events: ['report.final'] });
  await hooks.createWebhook(t.scope, { url: 'https://b.example.com/h' });
  const res = await t.b.post('/field/webhooks', { project: String(t.pid), action: 'test', id: String(a.id) });
  assert.ok([200, 302, 303].includes(res.statusCode), res.body);
  const jobs = await queued();
  assert.equal(jobs.length, 1);
  assert.equal(payloadOf(jobs[0]).event, 'ping'); assert.equal(payloadOf(jobs[0]).webhookId, a.id);
});

// r7 (#104 re-check): IPv6 spellings of private/metadata targets are refused both when saved and at delivery, the
// socket is pinned to the checked address, and the real transport sends X-RankHub-Signature over the exact body.
test('SSRF guard, IPv6: compat, SIIT, expanded mapped, NAT64, 6to4, Teredo, ULA metadata are refused (must-fail fixtures)', async () => {
  for (const ip of ['::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '64:ff9b:1::a',
    '2002:7f00:1::', '2001:0:4136:e378::1', 'fd00:ec2::254', 'fe80::1%eth0', 'fec0::1', '100::1', 'ff02::1', '2001:db8::1']) assert.equal(crmHooks.isPrivateIp(ip), true, ip);
  for (const ip of ['2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '0:0:0:0:0:ffff:808:808']) assert.equal(crmHooks.isPrivateIp(ip), false, ip);
  const t = await tenant();
  for (const url of ['http://[::127.0.0.1]/x', 'http://[::ffff:0:7f00:1]/x', 'http://[0:0:0:0:0:ffff:a9fe:a9fe]/x', 'http://[2002:a9fe:a9fe::]/x', 'http://[64:ff9b::a9fe:a9fe]/x']) {
    await assert.rejects(hooks.createWebhook(t.scope, { url }), e => e.statusCode === 400, url);
  }
  for (const address of ['::7f00:1', 'fd00:ec2::254', '0:0:0:0:0:ffff:a9fe:a9fe', '2001:0:4136:e378::1']) {
    const r = await crmHooks.postSigned({ url: 'https://rebind6.example.com/hook', secret: 's', body: '{}', lookup: async () => [{ address, family: 6 }] });
    assert.equal(r.ok, false, address); assert.match(r.error, /private or reserved/, address);
  }
});

test('transport: connects only to the checked address and signs the exact body in X-RankHub-Signature', async () => {
  const https = (await import('node:https')).default;
  const { EventEmitter } = await import('node:events');
  const real = https.request;
  let seen = null;
  https.request = (opts, onRes) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = (body) => {
      opts.lookup('rebind.example.com', { all: true }, (err, list) => { seen = { opts, body, pinned: list }; });
      const res = new EventEmitter(); res.statusCode = 204; onRes(res); setImmediate(() => res.emit('close'));
    };
    return req;
  };
  try {
    const body = JSON.stringify({ id: 'fw_x', event: 'photo.created', data: { photo: { id: 7 } } });
    const r = await crmHooks.postSigned({ url: 'https://rebind.example.com/hook?a=1', secret: 'shh-test', body, deliveryKey: 'fw_x', event: 'photo.created', lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
    assert.equal(r.ok, true);
    assert.deepEqual(seen.pinned, [{ address: '93.184.216.34', family: 4 }], 'no second lookup: the socket gets the address that passed the guard');
    assert.equal(seen.body, body);
    assert.equal(seen.opts.headers['x-rankhub-signature'], `sha256=${crypto.createHmac('sha256', 'shh-test').update(body).digest('hex')}`);
    assert.equal(seen.opts.headers['x-rankhub-event'], 'photo.created');
    assert.equal(seen.opts.servername, 'rebind.example.com', 'TLS still verifies the named host');
    assert.equal(seen.opts.path, '/hook?a=1');
  } finally { https.request = real; }
});
