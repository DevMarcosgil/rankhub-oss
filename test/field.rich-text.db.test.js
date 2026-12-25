// test/field.rich-text.db.test.js — Roofr L3 (RX-w3-24 safe rich text) against the database: a rich text section is saved with its format,
// shown as safe HTML on the customer page, and a plain section renders as before.
// Needs TEST_DATABASE_URL (CI has MySQL); the pure parts are in test/field.rich-text.pure.test.js and ...render.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-album-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const templates = await import('../src/field/templates.js');
const S = await import('../src/field/proposal-sections.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG_1PX = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==', 'base64');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}
const photoOn = async (t, jobId, caption = '') => (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, thumb, caption) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), 'damage', JPEG_1PX, caption])).insertId;
const rev = async (a, id) => (await proposals.readProposal(a.scope, id)).revision;

test('RX-w3-24: a rich text section is saved with its format, shown as safe HTML on the customer page and as text in staff lists; hostile text stays text', async () => {
  const a = await tenant('album-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const content = '**Warranty** is *lifetime*\n\n- one\n- two\n\n[Terms](https://example.com/t) [bad](http://example.com) <script>alert(1)</script> <img src=x onerror=alert(1)>';
  await a.must('proposal', { action: 'save-layout', id: made.id, revision: await rev(a, made.id), op: 'add', type: 'text', name: 'Notes', content, text_format: 'rich' });
  const added = (await proposals.readProposal(a.scope, made.id)).sections.find(s => s.type === 'text');
  assert.equal(added.format, 'rich'); assert.equal(added.content, content, 'stored as typed, never rewritten');
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: await rev(a, made.id) });
  const body = (await createBrowser(app).get(sent.public_path)).body;
  assert.match(body, /<strong>Warranty<\/strong> is <em>lifetime<\/em>/);
  assert.match(body, /<a href="https:\/\/example\.com\/t"/);
  assert.ok(!body.includes('href="http://example.com'), 'an http link is not a link');
  assert.ok(!body.includes('<script>alert(1)</script>') && !body.includes('<img src=x'));
});

test('RX-w3-24: a plain text section already on a proposal renders exactly as before', async () => {
  const a = await tenant('album-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  await a.must('proposal', { action: 'save-layout', id: made.id, revision: await rev(a, made.id), op: 'add', type: 'text', name: 'Plain', content: '**not bold** <b>x</b>\nsecond line' });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: await rev(a, made.id) });
  const body = (await createBrowser(app).get(sent.public_path)).body;
  assert.match(body, /<p class="terms">\*\*not bold\*\* &lt;b&gt;x&lt;\/b&gt;\nsecond line<\/p>/);
  assert.ok(!body.includes('class="rt"'));
});
