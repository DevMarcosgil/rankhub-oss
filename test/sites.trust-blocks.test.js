// test/sites.trust-blocks.test.js - RX-w7-06: Google reviews and project photos on a native site, from records already in RankHub.
// Real app, real test database. Every review and photo here is inserted by the test; nothing is seeded by the product.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-site-trust-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const share = await import('../src/field/share.js');
const T = await import('../src/sites/site-trust.js');
const S = await import('../src/sites/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/crm/${tool}?format=json&project=${projectId}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, must, scope: { workspaceId, projectId, userId, admin: true }, site: { workspace_id: workspaceId, project_id: projectId } };
}
const anon = () => createBrowser(app);
const pub = (p) => anon().get(p, UA);
async function siteWith(a, elements) {
  const r = await a.must('sites', { action: 'create-site', kind: 'website', name: 'Trust site', template_key: 'blank-website' });
  const site = { id: r.id, slug: r.slug, pages: (await S.getSite(a.scope, r.id)).pages };
  await a.must('site-builder', { action: 'save-page', page_id: site.pages[0].id, content: JSON.stringify({ sections: [{ columns: [{ span: 12, elements }] }] }) });
  await a.must('sites', { action: 'publish-site', site_id: site.id });
  return site;
}
const review = (t, over = {}) => q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, show_in_widget, spam_status) VALUES (?,?,?,?,?,?,?,CURDATE(),?,?)',
  [t.workspaceId, t.projectId, over.source || 'google', over.ext || crypto.randomUUID(), over.author || 'Casey Customer', over.rating ?? 5, over.body ?? 'Fast and tidy crew', over.show ?? 1, over.spam || '']);
let n = 0;
const photo = async (t, jobId, over = {}) => Number((await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, caption, deleted_at) VALUES (?,?,?,?,?,'after',?,?)",
  [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), over.kind || 'photo', over.caption ?? `Secret caption ${++n}`, over.deleted || null])).insertId);

test('reviews: only Google, 4 and 5 stars, with text, not spam, switched on, of this project; the page shows them without the reviewer name', async () => {
  const a = await tenant('a@trust.test'); const b = await tenant('b@trust.test');
  await review(a, { author: 'Ada Lovelace', body: 'Shown review one' });
  await review(a, { author: 'Bo Cole', rating: 4, body: 'Shown review two' });
  await review(a, { rating: 3, body: 'Three stars hidden' });
  await review(a, { show: 0, body: 'Switched off hidden' });
  await review(a, { spam: 'spam', body: 'Spam hidden' });
  await review(a, { source: 'facebook', body: 'Facebook hidden' });
  await review(a, { body: '' });
  await review(b, { body: 'Other workspace hidden' });
  const list = await T.siteReviews(a.site);
  assert.deepEqual(list.map((r) => r.body).sort(), ['Shown review one', 'Shown review two']);
  assert.deepEqual((await T.siteReviews(b.site)).map((r) => r.body), ['Other workspace hidden']);
  const s = await siteWith(a, [{ type: 'google_reviews', count: 6 }]);
  const html = (await pub(`/site/${s.slug}`)).body;
  assert.match(html, /Shown review one/); assert.match(html, /Shown review two/);
  for (const hidden of ['Three stars hidden', 'Switched off hidden', 'Spam hidden', 'Facebook hidden', 'Other workspace hidden']) assert.ok(!html.includes(hidden), hidden);
  assert.ok(!html.includes('Ada L.') && !html.includes('Lovelace'), 'no reviewer name unless the owner turns it on');
  const named = await siteWith(a, [{ type: 'google_reviews', show_names: true }]);
  assert.match((await pub(`/site/${named.slug}`)).body, /Ada L\./);
});

test('reviews: nothing chosen is nothing drawn, and the page never invents a review', async () => {
  const a = await tenant('empty@trust.test');
  const s = await siteWith(a, [{ type: 'heading', text: 'Hello', level: 1 }, { type: 'google_reviews' }]);
  const html = (await pub(`/site/${s.slug}`)).body;
  assert.ok(!html.includes('el-google_reviews'), 'no empty block for a visitor');
  assert.ok(!html.includes('Reviews from Google'));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_reviews'))[0].n, 0, 'nothing was seeded');
});

test('photos: only the photos picked on a published showcase link; a whole-job link, a trashed photo, a video and another workspace show nothing; no caption, job or address on the page', async () => {
  const a = await tenant('p@trust.test'); const b = await tenant('q@trust.test');
  const job = await field.createJobTx(a.scope, { customer_name: 'Rita Roofowner', address: '12 Oak Street, Richmond, KY 40475' });
  const bjob = await field.createJobTx(b.scope, { customer_name: 'Other Owner', address: '9 Elm Street, Lexington, KY 40507' });
  const p1 = await photo(a, job.id); const p2 = await photo(a, job.id); const p3 = await photo(a, job.id);
  const trashed = await photo(a, job.id, { deleted: new Date() }); const video = await photo(a, job.id, { kind: 'video' });
  const bp = await photo(b, bjob.id);
  const picked = await share.createShareLink(a.scope, { kind: 'showcase', job_id: job.id, title: 'Rita Roofowner at 12 Oak Street', photo_ids: [p1, p2, trashed, video] });
  await share.createShareLink(a.scope, { kind: 'showcase', job_id: job.id, title: 'Whole job, nothing picked' }); // would show the whole job: not opt-in
  await share.createShareLink(b.scope, { kind: 'showcase', job_id: bjob.id, photo_ids: [bp] });
  const list = await T.sitePhotos(a.site, 'https://app.example');
  assert.deepEqual(list.map((x) => x.src).sort(), [`https://app.example/s/${picked.token}/thumb/${p1}`, `https://app.example/s/${picked.token}/thumb/${p2}`].sort());
  const s = await siteWith(a, [{ type: 'photo_showcase', count: 12 }]);
  const html = (await pub(`/site/${s.slug}`)).body;
  assert.ok(html.includes(`/s/${picked.token}/thumb/${p1}`) && html.includes(`/s/${picked.token}/thumb/${p2}`));
  assert.ok(!html.includes(`/thumb/${p3}`) && !html.includes(`/thumb/${trashed}`) && !html.includes(`/thumb/${video}`) && !html.includes(`/thumb/${bp}`));
  for (const secret of ['Secret caption', 'Rita', 'Roofowner', '12 Oak', 'Richmond', 'Other Owner', 'Elm Street']) assert.ok(!html.includes(secret), `${secret} is not on the public page`);
});

test('photos: revoking the showcase link takes its photos off the site; count limits the list', async () => {
  const a = await tenant('r@trust.test');
  const job = await field.createJobTx(a.scope, { customer_name: 'Sam Sample' });
  const ids = [await photo(a, job.id), await photo(a, job.id), await photo(a, job.id)];
  const link = await share.createShareLink(a.scope, { kind: 'showcase', job_id: job.id, photo_ids: ids });
  const s = await siteWith(a, [{ type: 'photo_showcase', count: 2 }]);
  assert.equal(((await pub(`/site/${s.slug}`)).body.match(/<li><img /g) || []).length, 2, 'count limits the list');
  await q('UPDATE field_share_links SET revoked_at=NOW() WHERE id=? AND workspace_id=? AND project_id=?', [link.id, a.workspaceId, a.projectId]);
  assert.ok(!(await pub(`/site/${s.slug}`)).body.includes('el-photo_showcase'), 'nothing is drawn once the link is revoked');
});
