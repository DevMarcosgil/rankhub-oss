// test/field.photos-page.test.js — /field/photos and the job Photos tab: grid by stage, trash view, pairs, map list,
// bulk actions through the REST routes (lane 3).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function tenant(email = 'a@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, b, pid: p.insertId };
}
const add = (scope, o = {}) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, ...o });
const del = (t, url) => t.b.request({ method: 'DELETE', url });

test('photos page: grid grouped by stage for one job, other jobs excluded, job tab renders the same grid', async () => {
  const t = await tenant();
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address: '1 Main St' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Ann Lee' });
  await add(t.scope, { job_id: j1.id, stage: 'before', caption: 'Front slope' });
  await add(t.scope, { job_id: j1.id, stage: 'after', caption: 'Ridge cap' });
  await add(t.scope, { job_id: j2.id, stage: 'before', caption: 'Other job' });
  const r = await t.b.get(`/field/photos?project=${t.pid}&job=${j1.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /data-stage="before"/);
  assert.match(r.body, /data-stage="after"/);
  assert.ok(r.body.includes('Front slope') && r.body.includes('Ridge cap'));
  assert.ok(!r.body.includes('Other job'));
  const tab = await t.b.get(`/field/job?project=${t.pid}&job=${j1.id}&tab=photos`);
  assert.equal(tab.statusCode, 200);
  assert.ok(tab.body.includes('id="ph-root"') && tab.body.includes('Front slope'));
  assert.ok(tab.body.includes('tab=photos'), 'tab link present');
});

test('trash view lists trashed photos and restore brings them back', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const p = await add(t.scope, { job_id: j.id, caption: 'Gone for now' });
  assert.equal((await del(t, `/api/v1/field/photos/${p.id}?project=${t.pid}`)).statusCode, 200);
  assert.ok(!(await t.b.get(`/field/photos?project=${t.pid}&job=${j.id}`)).body.includes('Gone for now'));
  const trash = await t.b.get(`/field/photos?project=${t.pid}&job=${j.id}&trash=1`);
  assert.ok(trash.body.includes('Gone for now'));
  assert.match(trash.body, /data-act="restore"/);
  assert.equal((await t.b.post(`/api/v1/field/photos/${p.id}/restore?project=${t.pid}`, {})).statusCode, 200);
  assert.ok((await t.b.get(`/field/photos?project=${t.pid}&job=${j.id}`)).body.includes('Gone for now'));
});

test('pairs: two ids make a pair shown side by side', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const a = await add(t.scope, { job_id: j.id, stage: 'before' });
  const b = await add(t.scope, { job_id: j.id, stage: 'after' });
  const res = await t.b.post(`/api/v1/field/photos/pair?project=${t.pid}`, { ids: [a.id, b.id] });
  assert.equal(res.statusCode, 200, res.body);
  const pr = res.json();
  assert.equal(pr.before_photo_id, a.id);
  assert.equal(pr.after_photo_id, b.id);
  const page = (await t.b.get(`/field/photos?project=${t.pid}&job=${j.id}`)).body;
  assert.match(page, /class="ph-pair"/);
  assert.match(page, new RegExp(`photos/${a.id}/thumb`));
});

test('MUST FAIL: pairing three ids is a 400 and creates no pair', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await add(t.scope, { job_id: j.id })).id);
  const res = await t.b.post(`/api/v1/field/photos/pair?project=${t.pid}`, { ids });
  assert.equal(res.statusCode, 400, res.body);
  assert.equal((await t.b.post(`/api/v1/field/photos/pair?project=${t.pid}`, { ids: [ids[0]] })).statusCode, 400);
  assert.equal((await photos.listPairs(t.scope, j.id)).length, 0);
});

test('map list: photos with GPS get an Open in Google Maps link, no embedded tiles', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  await add(t.scope, { job_id: j.id, caption: 'With GPS', lat: 37.7479, lng: -84.2947 });
  await add(t.scope, { job_id: j.id, caption: 'No GPS' });
  const body = (await t.b.get(`/field/photos?project=${t.pid}&job=${j.id}`)).body;
  assert.match(body, /Photo map \(1 with a location\)/); // r11 photos (BQ-31): the list became a map panel
  assert.ok(body.includes('https://www.google.com/maps?q=37.7479,-84.2947'));
  assert.ok(body.includes('Open in Google Maps'));
  assert.doesNotMatch(body, /<iframe/);
});

test('bulk tag and move through the routes show up on the page; photos in another workspace are not listed', async () => {
  const t = await tenant();
  const o = await tenant('other@example.com');
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Ann Lee' });
  const a = await add(t.scope, { job_id: j1.id, caption: 'Move me' });
  await add(o.scope, { caption: 'Not yours' });
  const tag = (await photos.listTags(t.scope)).find(x => x.name === 'Roof');
  assert.equal((await t.b.post(`/api/v1/field/photos/tag?project=${t.pid}`, { ids: [a.id], tag_ids: [tag.id] })).statusCode, 200);
  assert.equal((await t.b.post(`/api/v1/field/photos/move?project=${t.pid}`, { ids: [a.id], job_id: j2.id })).statusCode, 200);
  const page = (await t.b.get(`/field/photos?project=${t.pid}&job=${j2.id}`)).body;
  assert.ok(page.includes('Move me') && page.includes('Roof'));
  assert.ok(!(await t.b.get(`/field/photos?project=${t.pid}`)).body.includes('Not yours'));
});

test('pair order: equal stages order by taken_at (older = before) whatever the click order', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const older = await add(t.scope, { job_id: j.id, stage: 'during', taken_at: new Date('2026-10-01T15:00:00Z') });
  const newer = await add(t.scope, { job_id: j.id, stage: 'during', taken_at: new Date('2026-10-02T15:00:00Z') });
  const res = await t.b.post(`/api/v1/field/photos/pair?project=${t.pid}`, { ids: [newer.id, older.id] });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().before_photo_id, older.id);
  assert.equal(res.json().after_photo_id, newer.id);
});

test('feed shows the before/after pair card; /original redirects only to https drive links', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const a = await add(t.scope, { job_id: j.id, stage: 'before' });
  const b = await add(t.scope, { job_id: j.id, stage: 'after' });
  await t.b.post(`/api/v1/field/photos/pair?project=${t.pid}`, { ids: [a.id, b.id] });
  assert.match((await t.b.get(`/field/feed?project=${t.pid}`)).body, /class="ph-pair feed-pair"/);
  await photos.setDriveFile(t.scope, { id: a.id, drive_file_id: 'x', drive_url: 'http://example.com/x', upload_status: 'mirrored' });
  assert.equal((await t.b.get(`/api/v1/field/photos/${a.id}/original?project=${t.pid}`)).statusCode, 404);
  await photos.setDriveFile(t.scope, { id: a.id, drive_file_id: 'x', drive_url: 'https://drive.google.com/x', upload_status: 'mirrored' });
  assert.equal((await t.b.get(`/api/v1/field/photos/${a.id}/original?project=${t.pid}`)).statusCode, 302);
});

test('ROS App View opens at job albums, scopes search, and keeps job context through capture, review and reporting', async () => {
  const { config } = await import('../src/config.js');
  const prior = config.ui.appLibrary;
  config.ui.appLibrary = true;
  try {
    const t = await tenant();
    const other = await tenant('isolated@example.com');
    await field.createJobTx(other.scope, { address: 'Outside this workspace', customer_name: 'Elsewhere' });
    const job = await field.createJobTx(t.scope, { address: '65 Walnut Lane', customer_name: 'June' });
    await field.createJobTx(t.scope, { address: '2 Birch Lane', customer_name: 'Tim' });
    const flashing = await add(t.scope, { job_id: job.id, stage: 'before', caption: 'Cracked flashing' });
    await add(t.scope, { job_id: job.id, stage: 'after', caption: 'Finished seam' });
    const base = '/field/photos?project=' + t.pid;
    const home = await t.b.get(base);
    assert.ok(home.body.includes('Job albums'), 'Photos should lead with job albums');
    assert.match(home.body, /Take photos/);
    assert.ok(home.body.includes('65 Walnut Lane'));
    assert.ok(!home.body.includes('Outside this workspace'));
    const found = await t.b.get(base + '&find=walnut');
    assert.ok(found.body.includes('65 Walnut Lane') && !found.body.includes('2 Birch Lane'));
    const album = await t.b.get(base + '&job=' + job.id + '&stage=before');
    assert.ok(album.body.includes('href="/field/job?project=' + t.pid + '&amp;job=' + job.id + '">‹ Back to this job'));
    assert.ok(!home.body.includes('Back to this job'));
    assert.ok(album.body.includes('Cracked flashing') && !album.body.includes('Finished seam'));
    assert.ok(album.body.includes('/field/camera?project=' + t.pid + '&amp;job_id=' + job.id));
    assert.ok(album.body.includes('/field/reports?project=' + t.pid + '&amp;job=' + job.id));
    assert.ok(album.body.includes('data-photo-add'));
    const detail = '/field/photo?project=' + t.pid + '&id=' + flashing.id + '&from=album';
    const reader = await t.b.get(detail);
    assert.ok(reader.body.includes('pa-reader') && reader.body.includes('65 Walnut Lane'));
    const saved = await t.b.post('/field/photo', { project: t.pid, id: flashing.id, from: 'album', action: 'comment', body: 'Check this seam.' });
    assert.equal(saved.statusCode, 302);
    assert.equal(new URL(saved.headers.location, 'http://localhost').searchParams.get('from'), 'album');
    const commented = await t.b.get(saved.headers.location);
    assert.ok(commented.body.includes('Check this seam.') && commented.body.includes('Comment added.'));
    assert.ok((await t.b.get(base + '&find=unknown')).body.includes('No jobs match this search.'));

    assert.ok((await t.b.get(base + '&tools=1')).body.includes('id="ph-root"'));
    const recent = await t.b.get(base + '&section=recent&q=flashing');
    assert.ok(recent.body.includes('Cracked flashing') && !recent.body.includes('Finished seam'));
    assert.ok((await t.b.get(base + '&format=json')).json().extra.photos.items.length === 2);
    await t.b.post('/library/view', { view: 'classic' });
    assert.ok((await t.b.get(base)).body.includes('id="ph-root"'));
  } finally {
    config.ui.appLibrary = prior;
  }
});

test('ROS App View shows only assigned albums and keeps editing controls tied to the photo owner', async () => {
  const { config } = await import('../src/config.js');
  const team = await import('../src/field/team.js');
  const prior = config.ui.appLibrary;
  config.ui.appLibrary = true;
  try {
    const t = await tenant();
    const { workspaceId } = t.scope;
    const { insertId: uid } = await q("INSERT INTO users (workspace_id,email,name,password_hash,role,email_verified_at) VALUES (?,?,?,'fixture','member',NOW())",
      [workspaceId, 'crew@example.com', 'Crew member']);
    const role = await team.createRole(t.scope, { name: 'Assigned crew', permissions: ['jobs.view', 'jobs.assigned_only'] });
    await team.setUserRole(t.scope, { user_id: uid, role_id: role.id });
    const mine = await field.createJobTx(t.scope, { address: 'Assigned street', customer_name: 'Assigned customer' });
    const other = await field.createJobTx(t.scope, { address: 'Private street', customer_name: 'Private customer' });
    await q('INSERT INTO field_job_assignments (workspace_id,project_id,job_id,user_id,role_label) VALUES (?,?,?,?,?)', [workspaceId, t.pid, mine.id, uid, 'crew']);
    const photo = await add(t.scope, { job_id: mine.id, caption: 'Office capture' });
    const b = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
    const base = '/field/photos?project=' + t.pid;
    const home = await b.get(base);
    assert.ok(home.body.includes('Assigned street') && !home.body.includes('Private street'));
    assert.equal((await b.get(base + '&job=' + other.id)).statusCode, 404);
    const album = await b.get(base + '&job=' + mine.id);
    assert.ok(album.body.includes('Office capture') && !album.body.includes('Customer galleries'));
    const reader = await b.get('/field/photo?project=' + t.pid + '&id=' + photo.id + '&from=album');
    assert.ok(reader.body.includes('Add a comment') && !reader.body.includes('Edit caption and stage'));
  } finally {
    config.ui.appLibrary = prior;
  }
});

test('phone job list keeps three addresses visible beside compact album covers', async t => {
  const { launchPhone } = await import('../scripts/lib/cdp-phone.mjs');
  const phone = await launchPhone({ width: 414, height: 820 });
  if (!phone) {
    assert.ok(!process.env.CI, 'CI needs Chrome to check the album layout');
    t.skip('Chrome is unavailable');
    return;
  }
  t.after(() => phone.close());
  const { config } = await import('../src/config.js');
  const previous = config.ui.appLibrary;
  config.ui.appLibrary = true;
  t.after(() => { config.ui.appLibrary = previous; });

  const { scope, pid } = await tenant();
  for (const address of ['86 Maple Avenue', '240 Willow Lane', '18 Ash Court']) {
    const job = await field.createJobTx(scope, { address, customer_name: 'Sample customer' });
    await add(scope, { job_id: job.id });
  }
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = signSession({ uid: scope.userId, wid: scope.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  await phone.setCookies(base, { rh_session: session });
  await phone.open(base + '/field/photos?project=' + pid);
  const layout = await phone.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.pa-album')];
    return {
      covers: rows.map(row => row.querySelector('.pa-cover').getBoundingClientRect().width),
      textWidths: rows.map(row => row.querySelector('.pa-copy').getBoundingClientRect().width),
      lastAddressBottom: rows.at(-1)?.querySelector('.pa-copy strong')?.getBoundingClientRect().bottom,
      dockTop: document.querySelector('.lib-dock')?.getBoundingClientRect().top,
    };
  })()`);
  assert.deepEqual(layout.covers, [56, 56, 56]);
  assert.ok(layout.textWidths.every(width => width >= 200), 'addresses have room beside the cover');
  assert.ok(layout.lastAddressBottom <= layout.dockTop, 'the third address fits above the navigation: ' + JSON.stringify(layout));
});
