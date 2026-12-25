import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.AI_TWIN_STUDIO = '1';
delete process.env.AI_TWIN_RENDER;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const path = '/ros/grow/twin';
const draft = { action: 'save', title: 'New gutter guards', script: 'Check your gutters before the storm. Call us for help.', presenter: 'mascot' };
let app, owner, browser, project, second, url;
const session = ({ workspaceId, userId }) => 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => {
  assert.ok(ok);
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'twin@example.com', password: 'longenough123', workspaceName: 'Studio fixture' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  const add = async name => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, name, name + '.example'])).insertId;
  project = await add('Pine');
  second = await add('Fir');
  url = path + '?project=' + project;
  app = await buildApp({ logger: false });
  browser = createBrowser(app, { cookie: session(owner) });
});
after(async () => { await app?.close(); await closePool(); });

test('studio stays unmounted and out of Grow when opted out', async () => {
  config.rosFullSuite.twin = false;
  const dark = await buildApp({ logger: false });
  try {
    const b = createBrowser(dark, { cookie: session(owner) });
    assert.equal((await b.get(url)).statusCode, 404);
    assert.doesNotMatch((await b.get('/ros/grow?project=' + project)).body, /AI Twin/);
  } finally { await dark.close(); config.rosFullSuite.twin = true; }
});

test('combined Grow retains launch, report, licenses, journey and a scoped studio switcher', async () => {
  const grow = await browser.get('/ros/grow?project=' + project);
  assert.equal(grow.statusCode, 200);
  for (const tool of ['launch', 'report', 'licenses', 'journey', 'twin']) {
    assert.ok(grow.body.includes('/ros/grow/' + tool + '?project=' + project), tool);
  }
  const studio = await browser.get(url);
  assert.ok(studio.body.includes('action="/ros/grow/twin" method="get"'));
  assert.ok(studio.body.includes('name="project" value="' + second + '"'));
  assert.ok(studio.body.includes('href="/ros/grow?project=' + project + '"'));
});

test('owner access from Grow, safe brief, no media or provider calls on read', async () => {
  const page = await browser.get(url);
  assert.equal(page.statusCode, 200, page.body.slice(0, 150));
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /AI Twin/);
  assert.match(page.body, /name="_csrf"/);
  assert.match((await browser.get('/ros/grow?project=' + project)).body, /\/ros\/grow\/twin\?project=/);
  const brief = await browser.get(path + '/brief?project=' + project + '&starter=storm');
  assert.equal(brief.statusCode, 200);
  assert.match(brief.headers['content-disposition'], /attachment/);
  assert.match(brief.body, /storm/i);
  assert.doesNotMatch(brief.body, /example.com|API_KEY|voice_id/);
  assert.equal((await app.inject({ method: 'POST', url, headers: { cookie: session(owner) }, payload: draft })).statusCode, 403);
  assert.equal((await browser.post(url, { ...draft, presenter: 'owner' })).statusCode, 409);
  assert.equal((await browser.post(url, { ...draft, presenter: 'crew' })).statusCode, 400);
  assert.equal((await browser.post(url, { ...draft, project: second })).statusCode, 404);
});

const fixture = { movie: Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2'), voice: Buffer.from('RIFF0000WAVEfmt 12345678'), poster: Buffer.from('ffd8ffe0ffff000000000000ffd9', 'hex') };
async function upload(fields, pid = project) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (Buffer.isBuffer(value)) form.append(key, new Blob([value]), 'fixture.bin');
    else form.append(key, value);
  }
  const req = new Request('http://localhost/', { method: 'POST', body: form });
  return browser.post(path + '/upload?project=' + pid, Buffer.from(await req.arrayBuffer()), { 'content-type': req.headers.get('content-type') });
}
const lastFilm = () => one('SELECT * FROM twin_films WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [owner.workspaceId, project]);

test('draft, manual assets, preview, review, export and deletion are private, versioned and server-controlled', async () => {
  const saved = await browser.post(url, { ...draft, status: 'approved', disclosure: 'no', caption: '<script>alert(1)</script>' });
  assert.equal(saved.statusCode, 303);
  const { id, status, revision } = await lastFilm();
  assert.equal(status, 'draft');
  const update = (action, extra = {}) => browser.post(url, { action, id, revision, ...extra });
  assert.equal((await update('approve')).statusCode, 409);
  assert.equal((await update('render', { confirm: 'yes' })).statusCode, 409);
  assert.equal((await one('SELECT COUNT(*) AS n FROM spend_reservations WHERE workspace_id=?', [owner.workspaceId])).n, 0);
  const page = await browser.get(url);
  assert.match(page.body, /AI-generated/);
  assert.doesNotMatch(page.body, /<script>alert/);
  const other = path + '?project=' + second;
  assert.doesNotMatch((await browser.get(other)).body, /New gutter guards/);
  assert.equal((await browser.post(other, { action: 'approve', id, revision })).statusCode, 404);
  const files = { action: 'import', id, revision, movie: fixture.movie, short: fixture.movie, poster: fixture.poster };
  assert.equal((await upload({ ...files, movie: Buffer.from('bad') })).statusCode, 400);
  await q("INSERT INTO twin_media (workspace_id,project_id,owner_id,profile_id,film_id,kind,chunk_no,mime,size_bytes,ciphertext) VALUES (?,?,?,0,99999,'movie',0,'video/mp4',536870912,'quota-test')", [owner.workspaceId, project, owner.userId]);
  assert.equal((await upload(files)).statusCode, 413);
  await q('DELETE FROM twin_media WHERE workspace_id=? AND project_id=? AND film_id=99999', [owner.workspaceId, project]);
  assert.equal((await upload(files)).statusCode, 303);
  const media = path + '/' + id + '/movie?project=' + project;
  assert.equal((await browser.get(media + '&download=1')).statusCode, 409);
  assert.equal((await browser.get(path + '/' + id + '/movie?project=' + second)).statusCode, 404);
  const partial = await browser.get(media, { range: 'bytes=4-7' });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.body, 'ftyp');
  assert.equal((await update('approve')).statusCode, 409);
  const review = await lastFilm();
  assert.equal(review.status, 'review');
  assert.equal((await update('approve', { revision: review.revision, confirm: 'yes' })).statusCode, 303);
  assert.equal((await lastFilm()).status, 'approved');
  const link = path + '/' + id + '/caption?project=' + project + '&revision=' + (await lastFilm()).revision;
  const cap = await browser.get(link);
  assert.equal(cap.statusCode, 200);
  assert.match(cap.headers['content-disposition'], /attachment/);
  assert.match(cap.headers['cache-control'], /no-store/);
  assert.match(cap.headers['content-type'], /^text\/plain/);
  assert.equal(cap.body.split('AI-generated presenter and voice.').length, 2);
  assert.ok(cap.body.includes('#HomeServices #LocalBusiness'));
  assert.equal((await browser.get(link.replace('project=' + project, 'project=' + second))).statusCode, 404);
  assert.equal((await browser.get(link.replace(/revision=.+/, 'revision=1'))).statusCode, 409);
  const download = await browser.get(media + '&download=1');
  assert.match(download.headers['content-disposition'], /attachment/);
  assert.deepEqual(download.rawPayload, fixture.movie);
  assert.equal((await update('unapprove', { revision: (await lastFilm()).revision, confirm: 'yes' })).statusCode, 303);
  assert.equal((await browser.get(link)).statusCode, 409);
  assert.equal((await browser.get(media + '&download=1')).statusCode, 409);
  assert.equal((await update('remove', { revision: (await lastFilm()).revision, confirm: 'yes' })).statusCode, 303);
  assert.equal((await browser.get(media)).statusCode, 404);
  assert.equal(await lastFilm(), null);
});

test('one explicitly consented owner profile only, encrypted private samples and revocation', async () => {
  const samples = { action: 'setup', clip: fixture.movie, voice: fixture.voice };
  assert.equal((await upload(samples)).statusCode, 400);
  samples.consent = 'yes';
  assert.equal((await upload(samples)).statusCode, 303);
  assert.equal((await upload(samples)).statusCode, 409);
  assert.equal((await upload(samples, second)).statusCode, 409);
  const bytes = await one("SELECT ciphertext FROM twin_media WHERE workspace_id=? AND project_id=? AND kind='voice'", [owner.workspaceId, project]);
  assert.ok(bytes.ciphertext);
  assert.ok(!String(bytes.ciphertext).includes(fixture.voice.toString('base64')));
  assert.equal((await browser.post(url, { ...draft, presenter: 'owner' })).statusCode, 303);
  assert.equal((await browser.post(path + '?project=' + second, { ...draft, presenter: 'owner' })).statusCode, 409);
  assert.equal((await browser.post(url, { action: 'revoke', confirm: 'yes', profile: (await lastFilm()).profile_id })).statusCode, 303);
  assert.equal(await lastFilm(), null);
  assert.equal((await one('SELECT COUNT(*) AS n FROM twin_media WHERE workspace_id=? AND project_id=?', [owner.workspaceId, project])).n, 0);
  assert.equal((await browser.post(url, { ...draft, presenter: 'owner' })).statusCode, 409);
});

test('revocation during the first paid call removes the film and prevents any further transfers', async () => {
  const { studioFor } = await import('../src/twin/studio.js');
  const { createTwinProvider } = await import('../src/twin/provider.js');
  const current = { ...owner, projectId: project };
  const key = [owner.workspaceId, project, owner.userId].join(':');
  let calls = 0;
  const provider = createTwinProvider(process.env, async () => {
    calls++;
    await studio.submit({ action: 'revoke', profile: row.profile_id, confirm: 'yes' });
    return new Response('ID3sample', { headers: { 'content-type': 'audio/mpeg' } });
  });
  const studio = studioFor(current, { provider });
  await studio.upload({ action: 'setup', consent: 'yes', clip: fixture.movie, voice: fixture.voice });
  await studio.submit({ ...draft, presenter: 'owner' });
  const row = await lastFilm();
  const record = { avatarId: 'synthetic', voiceId: 'fixture', profileId: row.profile_id, maxCents: 1 };
  const mock = { AI_TWIN_RENDER: '1', ELEVENLABS_API_KEY: 'fixture', HEYGEN_API_KEY: 'fixture',
    AI_TWIN_PRESENTERS: JSON.stringify({ [key]: { owner: record } }) };
  const orig = Object.fromEntries(Object.keys(mock).map(k => [k, process.env[k]]));
  Object.assign(process.env, mock);
  try {
    await assert.rejects(studio.submit({ action: 'render', id: row.id, revision: row.revision,
      confirm: 'yes', maxCents: 1 }), /Video not found/);
    assert.equal(calls, 1);
    assert.equal(await lastFilm(), null);
    assert.equal((await one('SELECT COUNT(*) AS n FROM twin_media WHERE workspace_id=? AND project_id=?', [owner.workspaceId, project])).n, 0);
  } finally {
    for (const [key, value] of Object.entries(orig)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('real budget reservation serializes competing paid requests, status check is free and a cap blocks submission', async () => {
  const { studioFor } = await import('../src/twin/studio.js');
  const current = { ...owner, projectId: project };
  const keys = [owner.workspaceId, project, owner.userId].join(':');
  let billed = 0;
  const provider = {
    async submit() { billed++; return { movie: 'test-movie', short: 'test-short' }; },
    async collect() { return { movie: fixture.movie, short: fixture.movie, poster: fixture.poster }; },
  };
  const studio = studioFor(current, { provider });
  await q("UPDATE workspaces SET plan='free' WHERE id=?", [owner.workspaceId]);
  const present = { avatarId: 'verified', voiceId: 'recorded', maxCents: 75 };
  const mock = { AI_TWIN_RENDER: '1', ELEVENLABS_API_KEY: 'fixture', HEYGEN_API_KEY: 'fixture',
    AI_TWIN_PRESENTERS: JSON.stringify({ [keys]: { mascot: present } }) };
  const orig = Object.fromEntries(Object.keys(mock).map(k => [k, process.env[k]]));
  Object.assign(process.env, mock);
  try {
    await studio.submit(draft);
    const row = await lastFilm();
    const submit = { action: 'render', id: row.id, revision: row.revision, maxCents: 75, confirm: 'yes' };
    await assert.rejects(studio.submit({ ...submit, maxCents: 1 }), /current cost/);
    const attempts = await Promise.allSettled([studio.submit(submit), studio.submit(submit)]);
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(billed, 1);
    const sent = await lastFilm();
    assert.equal(sent.status, 'rendering');
    assert.ok(!sent.provider_ciphertext.includes('test-movie'));
    assert.equal((await one('SELECT state FROM spend_reservations WHERE workspace_id=? AND id=?', [owner.workspaceId, sent.reservation_id])).state, 'uncertain');
    process.env.AI_TWIN_PRESENTERS = mock.AI_TWIN_PRESENTERS.replace('recorded', 'different');
    await assert.rejects(studio.submit({ action: 'refresh', id: sent.id, revision: sent.revision }), /changed/);
    process.env.AI_TWIN_PRESENTERS = mock.AI_TWIN_PRESENTERS;
    await studio.submit({ action: 'refresh', id: sent.id, revision: sent.revision });
    assert.equal((await lastFilm()).status, 'review');
    await studio.submit(draft);
    await assert.rejects(studio.submit({ ...submit, id: (await lastFilm()).id }), /cap reached/);
    assert.equal(billed, 1);
  } finally {
    for (const [key, value] of Object.entries(orig)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('admins and other workspaces cannot use this studio or submit a script', async () => {
  const other = await createWorkspaceWithOwner({ email: 'second-twin@example.com', password: 'longenough123', workspaceName: 'Unrelated' });
  await setWorkspaceApps(other.workspaceId, APP_KEYS);
  assert.equal((await createBrowser(app, { cookie: session(other) }).get(url)).statusCode, 404);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?", [owner.workspaceId, owner.userId]);
  assert.equal((await browser.get(url)).statusCode, 403);
  assert.equal((await browser.post(url, draft)).statusCode, 403);
  assert.doesNotMatch((await browser.get('/ros/grow?project=' + project)).body, /AI Twin/);
});
