// test/r13-sales.view-tracking.test.js — r13 Roofr #33 (2026-10-06): first viewed, last viewed and a view count per /p
// link, shown on the proposal list and page. A customer open counts once per page load; the owner's own preview, link
// previews and HEAD requests do not; nothing is sent and no outside service is called. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-views-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
const counts = (id) => one('SELECT status, view_count, first_viewed_at, last_viewed_at FROM field_proposals WHERE id=?', [id]);

test('countsAsView (pure): GET by a customer counts; the own workspace, HEAD and link-preview fetchers do not', () => {
  assert.equal(proposals.countsAsView({ method: 'GET', userAgent: 'Mozilla/5.0 (iPhone)', staffWorkspaceId: null, workspaceId: 7 }), true);
  assert.equal(proposals.countsAsView({ method: 'GET', userAgent: 'Mozilla/5.0', staffWorkspaceId: 7, workspaceId: 7 }), false);
  assert.equal(proposals.countsAsView({ method: 'GET', userAgent: 'Mozilla/5.0', staffWorkspaceId: 8, workspaceId: 7 }), true, 'someone signed in elsewhere is a viewer');
  assert.equal(proposals.countsAsView({ method: 'HEAD', userAgent: 'Mozilla/5.0' }), false);
  for (const ua of ['facebookexternalhit/1.1', 'Slackbot-LinkExpanding 1.0', 'WhatsApp/2.23', 'Twitterbot/1.0', 'Mozilla/5.0 (compatible; Discordbot/2.0)']) assert.equal(proposals.countsAsView({ method: 'GET', userAgent: ua }), false, ua);
});

test('/p view tracking: staff preview not counted (and stays "sent"), each customer open counts once, bots do not, no outbound call; list and page show it', async () => {
  const a = await tenant('views-owner@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const other = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const draftToken = (await docPath((await proposals.readProposal(a.scope, other.id)).document_id)).slice(3); // never sent; hashed link (migration 253)
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const realFetch = globalThis.fetch; let outbound = 0;
  globalThis.fetch = async (...args) => { outbound++; return realFetch(...args); };
  try {
    const staff = await a.b.get(sent.public_path);
    assert.equal(staff.statusCode, 200);
    let c = await counts(made.id);
    assert.deepEqual([c.status, Number(c.view_count), c.first_viewed_at], ['sent', 0, null], 'the owner\'s own preview is not a view');

    const v = createBrowser(app);
    const first = await v.get(sent.public_path, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' });
    assert.equal(first.statusCode, 200);
    c = await counts(made.id);
    assert.deepEqual([c.status, Number(c.view_count)], ['viewed', 1]);
    assert.ok(c.first_viewed_at && c.last_viewed_at);
    const firstAt = new Date(c.first_viewed_at).getTime();
    await new Promise(r => setTimeout(r, 15));
    await v.get(`${sent.public_path}?format=json`, { 'user-agent': 'Mozilla/5.0' });
    c = await counts(made.id);
    assert.equal(Number(c.view_count), 2, 'one more per open');
    assert.equal(new Date(c.first_viewed_at).getTime(), firstAt, 'first viewed is set once');
    assert.ok(new Date(c.last_viewed_at).getTime() >= firstAt);
    await createBrowser(app).get(sent.public_path, { 'user-agent': 'facebookexternalhit/1.1' });
    assert.equal(Number((await counts(made.id)).view_count), 2, 'a link preview never counts');
    await createBrowser(app).request({ method: 'HEAD', url: sent.public_path });
    assert.equal(Number((await counts(made.id)).view_count), 2, 'HEAD never counts');
    assert.equal((await createBrowser(app).get(`/p/${draftToken}`)).statusCode, 404, 'a draft has no public page');
    assert.equal(Number((await counts(other.id)).view_count), 0, 'drafts never count');
    assert.equal(outbound, 0, 'no outbound call while tracking views');
  } finally { globalThis.fetch = realFetch; }

  const list = await a.b.get(`/field/proposals?view=table&project=${a.projectId}`); // Roofr lane H: cards are the default view, the table view carries the Views column
  assert.equal(list.statusCode, 200); assert.match(list.body, /<th>Views<\/th>/); assert.match(list.body, /class="r13-views">2 · last /);
  const json = (await a.b.get(`/field/proposals?format=json&project=${a.projectId}`)).json();
  assert.equal(json.extra.proposals.find(p => p.id === made.id).views.count, 2);
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.match(page.body, /Opened by the customer: 2 times/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type LIKE '%email%' OR type LIKE '%sms%'")).n), 0, 'nothing queued to send');
});
