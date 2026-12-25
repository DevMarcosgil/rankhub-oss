process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.CRM_I18N_PAGE_BODIES = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
import { encodeJpeg } from '../src/field/exif-strip.js';

const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createJobTx, createWorker } = await import('../src/field/store.js');
const { createEstimate } = await import('../src/field/estimating.js');
const { createEstimator } = await import('../src/field/estimator.js');
const { insertPhoto, trashPhoto } = await import('../src/field/photos.js');
const { tx } = await import('../src/crm/store.js');
const { insertProposal } = await import('../src/field/proposals.js');
const { createDocument } = await import('../src/crm/payments.js');
const thumb = encodeJpeg({ width: 8, height: 8, rgb: Buffer.alloc(192, 90) });
let app, browser, scope, project, other, job, contact, photo, proposal, field, crm, instant;

before(async () => {
  await ensureTestDb();
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'gallery@example.com', password: 'gallery-fixture-123', workspaceName: 'Gallery',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const business = async (name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [workspaceId, name, name + '.example'])).insertId;
  other = await business('First'); // A photo request without ?project will go to the wrong business.
  project = await business('Second');
  scope = { workspaceId, projectId: project, userId, role: 'owner' };
  const makeJob = async name => (await createJobTx(scope, { customer_name: name, description: 'Front steps', status: 'Needs Bid' })).id;
  job = await makeJob('Dana Snow');
  const row = await one('SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [workspaceId, project, job]);
  contact = row.contact_id;
  const add = async (job_id, caption, stage = 'before') => (await insertPhoto(scope, {
    client_uuid: crypto.randomUUID(), job_id, caption, stage, thumb, mime: 'image/jpeg',
  })).id;
  photo = await add(job, 'Landing <entrance>');
  await add(job, 'Painted steps', 'after');
  await add(await makeJob('Morgan Bell'), 'Other customer');
  await add(null, 'Not filed');
  await trashPhoto(scope, { id: await add(job, 'Removed') });
  field = await createEstimate(scope, { job_id: job, name: 'Stair repair' });
  crm = await createDocument(scope, { kind: 'estimate', contact_id: contact, field_job_id: job, title: 'Additional work' });
  proposal = await tx(db => insertProposal(db, scope, row, {
    template: { name: 'Refinish', id: null }, taxBp: 0, title: 'Refinish porch',
    options: [{ label: 'Single coat', key: 'good', ready: true, total_cents: 48200, lines: [] },
      { label: 'Two coats', key: 'better', ready: false, total_cents: 0, lines: [] }],
  }));
  instant = await createEstimator(scope, { name: 'Request a quote' });
  app = await buildApp({ logger: false });
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 });
  browser = createBrowser(app, { cookie });
});
after(async () => { await app?.close(); await closePool(); });

async function get(path, extra = '', pid = project, status = 200) {
  const r = await browser.get(path + '?project=' + pid + extra);
  assert.equal(r.statusCode, status, path + ' ' + r.body.slice(0, 180));
  return r.body;
}

const gallery = '/ros/capture/gallery';
test('gallery filters real customer photos by stage, respects customer, project and trash boundaries', async () => {
  const profile = await get('/ros/customers/' + contact);
  assert.ok(profile.includes(gallery + '?project=' + project + '&amp;customer=' + contact));
  const all = await get(gallery);
  assert.match(all, /Dana Snow/);
  assert.match(all, /Morgan Bell/);
  assert.doesNotMatch(all, /Not filed|Removed/);
  const page = await get(gallery, '&customer=' + contact + '&stage=before');
  assert.match(page, /Landing &lt;entrance&gt;/);
  assert.doesNotMatch(page, /Morgan Bell|Painted steps/);
  assert.match(await get(gallery, '&q=snow'), /Painted steps/);
  assert.doesNotMatch(await get(gallery, '&q=snow'), /Other customer/);
  assert.doesNotMatch(await get(gallery, '', other), /Landing/);
  await get(gallery, '&customer=' + contact, other, 404);
  await get(gallery, '&stage=bad', project, 400);
  await get(gallery, '&page=0', project, 400);
});

test('gallery, job and Capture use the selected business for actual image requests', async () => {
  const url = '/api/v1/field/photos/' + photo + '/thumb?project=' + project;
  for (const path of [gallery, '/ros/jobs/' + job, '/ros/capture']) assert.ok((await get(path)).includes(url), path);
  assert.ok((await get('/ros/capture')).includes(gallery));
  const r = await browser.get(url);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.rawPayload, thumb);
  assert.equal((await browser.get(url.split('?')[0])).statusCode, 404);
});

test('Today opens the exact draft and the record offers pricing, customer and job context', async () => {
  const query = '&kind=drafts&draft=' + proposal.document_id;
  const today = await get('/library/app/today');
  assert.ok(today.includes('/ros/estimates?project=' + project + query.replaceAll('&', '&amp;')));
  const drafts = await get('/ros/estimates', '&kind=drafts');
  assert.match(drafts, /Refinish porch/);
  assert.doesNotMatch(drafts, /Stair repair|Additional work/);
  const page = await get('/ros/estimates', query);
  assert.match(page, /Single coat/);
  assert.match(page, /\$482\.00/);
  assert.match(page, /Finish pricing/);
  assert.doesNotMatch(page, /\$0\.00/);
  assert.ok(page.includes('/field/proposal?project=' + project + '&amp;id=' + proposal.id));
  assert.ok(page.includes('/ros/jobs/' + job + '?project=' + project));
  await get('/ros/estimates', query, other, 404);
  await get('/ros/estimates', '&kind=drafts&draft=' + crm.id, project, 404);
  await get('/ros/estimates', '&kind=all&draft=not-an-id', project, 400);
});

test('job estimates distinguish the field estimate, CRM document and field proposal editor IDs', async () => {
  const detail = await get('/ros/jobs/' + job);
  for (const target of [
    '/field/proposal?project=' + project + '&amp;id=' + proposal.id,
    '/field/estimate?project=' + project + '&amp;id=' + field.id,
    '/crm/payments?project=' + project + '&amp;doc=' + crm.id,
  ]) assert.ok(detail.includes(target), target);
  assert.match(detail, /Additional work/);
  assert.match(detail, /Stair repair/);
  assert.doesNotMatch(await get('/ros/estimates', '&q=stair'), /Refinish porch|Additional work/);
});

test('Instant Estimator shows local outcomes only, supports validated changes and denies cross-project writes', async () => {
  const path = '/ros/estimates/instant/' + instant.id + '/status';
  const page = await get('/ros/estimates', '&kind=instant');
  assert.match(page, /Request a quote/);
  assert.ok(page.includes(path));
  assert.ok(!page.includes(instant.token));
  assert.doesNotMatch(await get('/ros/estimates', '&kind=instant', other), /Request a quote/);
  const set = async (pid, active) => browser.post(path, { project: String(pid), active });
  assert.equal((await set(other, '0')).statusCode, 404);
  assert.equal((await set(project, 'maybe')).statusCode, 400);
  for (const active of ['0', '1']) {
    const response = await set(project, active);
    assert.equal(response.statusCode, 303);
    assert.equal(response.headers.location, '/ros/estimates?project=' + project + '&kind=instant#link-' + instant.id);
    const row = await one('SELECT active FROM field_estimators WHERE workspace_id=? AND project_id=? AND id=?', [scope.workspaceId, project, instant.id]);
    assert.equal(row.active, Number(active));
  }
});

test('job board searches and filters by stage within the selected business', async () => {
  const results = await get('/ros/jobs', '&q=snow');
  assert.match(results, /Dana Snow/);
  assert.doesNotMatch(results, /Morgan Bell/);
  assert.match(results, /q=snow&amp;stage=needs_bid/);
  assert.doesNotMatch(await get('/ros/jobs', '&stage=paid'), /Dana Snow/);
  assert.match(await get('/ros/jobs', '&stage=needs_bid'), /Morgan Bell/);
  assert.doesNotMatch(await get('/ros/jobs', '&q=snow', other), /Dana Snow/);
});

test('Spanish page bodies preserve user-entered names and captions', async () => {
  const returnTo = '/ros/jobs/' + job + '?project=' + project;
  const switched = await browser.post('/settings/language/me', { language: 'es', return_to: returnTo });
  assert.equal(switched.statusCode, 303);
  assert.equal(switched.headers.location, returnTo);
  try {
    const html = await get(gallery);
    assert.match(html, /Galería de clientes/);
    assert.match(html, /Dana Snow/);
    assert.match(html, /Painted steps/);
    assert.match(await get('/ros/estimates'), /Presupuestos y propuestas/);
    assert.match(await get('/ros/capture'), /Tomar una foto/);
    assert.match(await get('/ros/jobs'), /Buscar un trabajo/);
    assert.match(await get('/ros/customers'), /Buscar un cliente/);
    assert.match(await get('/ros/schedule'), /Ver horario/);
    assert.match(await get('/ros/calls'), /Registrar llamada/);
    const today = await get('/ros/today');
    assert.match(today, /Prioridades/);
    assert.match(today, /Calcular y enviar la cotización/);
    assert.match(await get('/ros/customers', '&q=Missing'), /No hay clientes que coincidan con «Missing»/);
    const detail = await get('/ros/jobs/' + job);
    for (const word of ['Notas del trabajo', 'Guardar nota', 'Dana Snow', 'Antes', 'Fotos (', 'Mi idioma']) assert.ok(detail.includes(word), word);
    const checklist = await get('/ros/jobs/' + job + '/checklist');
    for (const word of ['Lista de tareas', 'Marcar como hecha', 'de 5 completadas', 'Fotos iniciales']) assert.ok(checklist.includes(word), word);
    const shifts = await get('/ros/timecards');
    for (const word of ['Registro de horas', 'Registrar entrada', 'Registrar salida', 'Aún no hay turnos registrados']) assert.ok(shifts.includes(word), word);
    assert.ok(shifts.includes('<option value="' + job + '"'));
    assert.doesNotMatch(shifts, /Job ID|Job Checklist|Crew Timecards/);
    const invalid = await browser.post('/ros/timecards/clock', { project, action: 'clock_in' });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.body, /Elige un trabajo/);
    await createWorker(scope, { name: 'Clock In', user_id: scope.userId });
    for (const action of ['clock_in', 'clock_out']) {
      const punch = await browser.post('/ros/timecards/clock', { project, job_id: job, action });
      assert.equal(punch.statusCode, 303, punch.body);
      const updated = await browser.get(punch.headers.location);
      assert.match(updated.body, action === 'clock_in' ? /Entrada registrada/ : /Salida registrada/);
      assert.match(updated.body, /<strong>Clock In<\/strong>/);
    }
  } finally {
    const reset = await browser.post('/settings/language/me', { language: '', return_to: '//bad.example/ros/jobs' });
    assert.match(reset.headers.location, /^\/settings\/language\?/);
  }
});

test('Capture files a draft once, shows it on the job and never restores trash', async () => {
  const path = '/api/ros/v2/capture/attach';
  const addDraft = async () => (await insertPhoto(scope, {
    client_uuid: crypto.randomUUID(), caption: 'Unsorted roof photo', thumb, mime: 'image/jpeg',
  })).id;
  const attach = draft_id => browser.post(path, { project, draft_id, job_id: job });
  const removed = await addDraft();
  await trashPhoto(scope, { id: removed });
  assert.equal((await attach(removed)).statusCode, 404);
  const draft = await addDraft();
  const row = () => one('SELECT job_id, revision FROM field_photos WHERE workspace_id=? AND project_id=? AND id=?', [scope.workspaceId, project, draft]);
  const initial = await row();
  assert.equal((await attach(draft)).statusCode, 200);
  assert.equal((await attach(draft)).statusCode, 409);
  const saved = await row();
  assert.equal(saved.revision, initial.revision + 1);
  assert.equal(saved.job_id, job);
  const log = await one("SELECT photo_count FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=? AND kind='photo' ORDER BY id DESC LIMIT 1", [scope.workspaceId, project, job]);
  assert.equal(log.photo_count, 1);
  assert.match(await get(gallery, '&customer=' + contact), /Unsorted roof photo/);
});

test('gallery pagination keeps the selected project, customer and search', async () => {
  for (let i = 1; i <= 25; i++) {
    await insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job, stage: 'damage',
      caption: 'Hail ' + i, thumb, mime: 'image/jpeg' });
  }
  const filters = '&customer=' + contact + '&stage=damage&q=Snow';
  const first = await get(gallery, filters);
  assert.equal(first.match(/class="ros-gallery-photo"/g).length, 24);
  assert.ok(first.includes(gallery + '?project=' + project + filters.replaceAll('&', '&amp;') + '&amp;page=2'));
  const last = await get(gallery, filters + '&page=2');
  assert.equal(last.match(/class="ros-gallery-photo"/g).length, 1);
  assert.doesNotMatch(last, /rel="next"/);
});
