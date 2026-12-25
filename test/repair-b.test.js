// repair-b (2026-10-07): batch B of docs/project/REPAIR-PLAN-2026-10-07.md.
//   04 the selected business survives links and redirects (rh_project follows ?project= / a posted project)
//   09 won revenue counts by closing date (crm_opportunities.closed_at), and the Won card says when a date is assumed
//   11 an anonymous multipart upload is refused before its body is buffered; the photo route checks the project first
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const rpt = await import('../src/crm/reporting.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, projects = ['One']) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const ids = [];
  for (const name of projects) ids.push((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}-${email.split('@')[0]}.example`])).insertId);
  const browser = (extraCookie = '') => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}${extraCookie ? `; ${extraCookie}` : ''}` });
  return { workspaceId, userId, ids, browser };
}
const projectCookie = (res) => { const h = [].concat(res.headers['set-cookie'] || []); const m = h.map(c => /^rh_project=(\d+)/.exec(c)).find(Boolean); return m ? Number(m[1]) : null; };
function multipart(fields, fileList = []) {
  const b = `----rhrepair${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${f.field || 'file'}"; filename="${f.name}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}

// ---------- 04 ----------
test('04: ?project=N makes N the remembered project; an id from another workspace is ignored; the keyword delete redirect keeps the business', async () => {
  const t = await tenant('cookie@example.com', ['One', 'Two']);
  const other = await tenant('other@example.com', ['Theirs']);
  const [p1, p2] = t.ids;
  // cookie says 1, the link says 2 -> the cookie follows the link
  let r = await t.browser(`rh_project=${p1}`).get(`/seo/dashboard?project=${p2}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal(projectCookie(r), p2, 'rh_project now remembers the project the link named');
  // the same project again: nothing to set
  r = await t.browser(`rh_project=${p2}`).get(`/seo/dashboard?project=${p2}`);
  assert.equal(projectCookie(r), null, 'no cookie write when it already matches');
  // a project outside the workspace never becomes the remembered one
  r = await t.browser(`rh_project=${p1}`).get(`/seo/dashboard?project=${other.ids[0]}`);
  assert.equal(projectCookie(r), null, 'a foreign project id is ignored');
  // a bare link after that lands on project 2 (the cookie was moved by the earlier visit)
  r = await t.browser(`rh_project=${p2}`).get('/seo/dashboard');
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Two/, 'the page is for project Two');
  // the keyword delete redirect names the project it worked on
  const k = await q('INSERT INTO keywords (project_id, keyword) VALUES (?,?)', [p2, 'roof repair richmond ky']);
  r = await t.browser(`rh_project=${p1}`).post(`/projects/${p2}/keywords/${k.insertId}/delete`, { project: String(p2) });
  assert.equal(r.statusCode, 302, r.body);
  assert.equal(r.headers.location, `/seo/position-tracking?project=${p2}`);
  assert.equal(projectCookie(r), p2, 'and the cookie followed the form project too');
});

// ---------- 09 ----------
async function dealSetup() {
  const t = await tenant('deals@example.com');
  const s = { workspaceId: t.workspaceId, projectId: t.ids[0], userId: t.userId };
  await crm.readPipeline(s, {});
  const stage = await one('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE p.project_id=? ORDER BY s.position LIMIT 1', [s.projectId]);
  const c = await crm.createContactTx(s, { name: 'Closing Date' });
  const d = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: stage.id, title: 'Roof', amount_cents: 500000 });
  return { s, d };
}
const closing = (id) => one('SELECT closed_at, closed_at_source, status FROM crm_opportunities WHERE id=?', [id]);

test('09: closing a deal stamps closed_at (event); saving the same status keeps it; reopening clears it', async () => {
  const { s, d } = await dealSetup();
  assert.equal((await closing(d.id)).closed_at, null, 'an open deal has no closing date');
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'won' });
  const first = await closing(d.id);
  assert.ok(first.closed_at, 'closed_at set on won'); assert.equal(first.closed_at_source, 'event');
  await new Promise(r => setTimeout(r, 20));
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'won' });
  assert.equal(String((await closing(d.id)).closed_at), String(first.closed_at), 'saving won again keeps the original closing date');
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'open' });
  const reopened = await closing(d.id);
  assert.equal(reopened.closed_at, null, 'reopened: no closing date'); assert.equal(reopened.closed_at_source, null);
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'abandoned' });
  assert.ok((await closing(d.id)).closed_at, 'abandoned is a closed state too');
});

test('09: won revenue counts by closing date, not creation date; backfilled dates are reported as assumed', async () => {
  const { s, d } = await dealSetup();
  // created 400 days ago, won today: inside a 1y window by closing date, outside by creation date
  await q('UPDATE crm_opportunities SET created_at = DATE_SUB(NOW(), INTERVAL 400 DAY) WHERE id=?', [d.id]);
  await depth.setDealStatus(s, { opportunity_id: d.id, status: 'won' });
  let dash = await rpt.dashboard(s, '1y');
  assert.equal(dash.won.count, 1, 'counted in the year it closed');
  assert.equal(dash.won.cents, 500000);
  assert.equal(dash.won.closedAssumed, 0);
  // a deal closed before the migration carries a backfilled date: counted, and reported as assumed
  await q("UPDATE crm_opportunities SET closed_at_source='backfill' WHERE id=?", [d.id]);
  dash = await rpt.dashboard(s, '1y');
  assert.equal(dash.won.count, 1); assert.equal(dash.won.closedAssumed, 1, 'the card can say one closing date is assumed');
  // closed 400 days ago (by its closing date): out of the 1y window although created today
  await q('UPDATE crm_opportunities SET created_at = NOW(), closed_at = DATE_SUB(NOW(), INTERVAL 400 DAY) WHERE id=?', [d.id]);
  dash = await rpt.dashboard(s, '1y');
  assert.equal(dash.won.count, 0, 'an old closing date is outside the window even when the deal was created today');
});

// ---------- 11 ----------
test('11: an anonymous multipart POST to a Field path is refused with 401 and nothing buffered; a signed-in one is read', async () => {
  const big = Buffer.alloc(2 * 1024 * 1024, 0x41); // 2 MB: more than Fastify's bodyLimit, the multipart path is the only one that would read it
  const m = multipart({ project: '1', action: 'upload-document' }, [{ name: 'huge.bin', bytes: big, type: 'application/octet-stream' }]);
  const anon = createBrowser(app, { cookie: '' });
  let r = await anon.post('/field/job?format=json', m.payload, { ...m.headers, accept: 'application/json' });
  assert.equal(r.statusCode, 401, r.body.slice(0, 200));
  assert.deepEqual(r.json(), { error: 'authentication_required' });
  r = await anon.post('/field/job', m.payload, m.headers);
  assert.equal(r.statusCode, 302, 'a browser form without a session goes to login');
  assert.match(r.headers.location, /^\/login/);
  // signed in: the same body reaches the route (which then answers for itself: here a CSRF refusal, proving the hook let it through)
  const t = await tenant('uploader@example.com');
  r = await t.browser().post(`/field/job?format=json&project=${t.ids[0]}`, m.payload, { ...m.headers, accept: 'application/json' });
  assert.notEqual(r.statusCode, 401, `signed in: not refused by the upload hook (${r.statusCode})`);
});

test('11: the photo upload refuses a project outside the workspace from the query before reading the file', async () => {
  const t = await tenant('photos@example.com');
  const other = await tenant('elsewhere@example.com');
  const m = multipart({ client_uuid: 'abc', job_id: '' }, [{ field: 'original', name: 'p.jpg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), type: 'image/jpeg' }]);
  const r = await t.browser().post(`/api/v1/field/photos/upload?project=${other.ids[0]}`, m.payload, { ...m.headers, accept: 'application/json' });
  assert.equal(r.statusCode, 404, r.body.slice(0, 200));
  assert.match(r.body, /Project not found|unknown_project/, `the project check answered before the stream: ${r.body.slice(0, 300)}`); // the route-context wrapper (app.js withContext) refuses first, the route's own check second
});
