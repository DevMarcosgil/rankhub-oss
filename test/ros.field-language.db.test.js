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
async function language(language) {
  const response=await browser.post('/settings/language/me',{language,return_to:'/ros/jobs'});
  assert.equal(response.statusCode,303);
}

test('assigned work, materials and photo reports localize controls while preserving original field records',async()=>{
  await language('es');
  for (const [page,words] of [
    ['hub',['Herramientas del trabajo','Front steps','Dana Snow','Enviar cotización']],
    ['materials',['Agregar material','Proveedor','Front steps']],
    ['photo-report',['Informe de fotos','Painted steps','Landing &lt;entrance&gt;','Durante']],
    ['completion',['Constancia de finalización','Front steps']],
  ]) {
    const body=await get('/ros/jobs/'+job+'/'+page);
    for (const word of words) assert.ok(body.includes(word),page+' · '+word);
    assert.doesNotMatch(body,/Back to Job|Print Sheet|Next Step:|Materials —/);
  }
  await get('/ros/jobs/'+job+'/hub','',other,404);
});

test('Spanish dispatch, scheduling, contact, calls, reminders and invalid-form feedback stay in the selected business',async()=>{
  await language('es');
  for(const [path,words] of [
    ['schedule/dispatch',['Despacho matutino','Imprimir despacho']],
    ['schedule/assign',['Asignar fecha','Fecha','Hora de inicio']],
    ['calls/log',['Registrar llamada','Guardar llamada']],
    ['customers/new',['Agregar cliente','Guardar cliente']],
    ['customers/'+contact,['Necesita cotización','1 de 1','Dana Snow']],
    ['reminders',['Recordatorios de seguimiento']],
  ]) {
    const html=await get('/ros/'+path);
    for (const word of words) assert.ok(html.includes(word),path+' · '+word);
  }
  const bad=await browser.post('/ros/customers/new',{project,name:'X'});
  assert.equal(bad.statusCode,303);
  const result=await browser.get(bad.headers.location);
  assert.match(result.body,/Escribe el nombre del cliente/);
  await language('en');
  assert.match(await get('/ros/customers/new'),/Save Customer/);
});

test('camera and draft controls use Spanish without changing stored stage IDs or names',async()=>{
  await language('es');
  const camera=await get('/field/camera');
  for (const label of ['Abrir cámara','Tomar foto','Subir archivos','GPS desactivado','Reintentar']) assert.ok(camera.includes(label),label);
  assert.match(camera,/data-cam="stage" value="before"/);
  const drafts=await get('/ros/capture/drafts');
  for (const label of ['Fotos y escaneos sin asignar','Adjuntar al trabajo','Not filed','Front steps']) assert.ok(drafts.includes(label),label);
  assert.doesNotMatch(drafts,/T\d\d:\d\d:\d\d\.\d+Z|Pick an open job/);
  await language('en');
  assert.match(await get('/field/camera'),/Open camera/);
});

test('display Eastern day and clock for both DST periods while keeping ISO API data and worker notes untouched',async()=>{
  const w=await createWorker(scope,{name:'Job',user_id:scope.userId});
  for (const date of ['2026-01-01 01:30:00','2026-07-01 01:30:00']) {
    await q('INSERT INTO field_time_entries (workspace_id,project_id,worker_id,job_id,started_at,ended_at,minutes,note) VALUES (?,?,?,?,?,DATE_ADD(?,INTERVAL 1 HOUR),60,?)',
      [scope.workspaceId,project,w.id,job,date,date,'Clock In']);
  }
  for (const lang of ['es','en']) {
    await language(lang);
    const html=await get('/ros/timecards');
    assert.match(html,/2025-12-31 20:30/);
    assert.match(html,/2026-06-30 21:30/);
    assert.match(html,/<strong>Job<\/strong>/);
    assert.match(html,/Clock In/);
    assert.match(html,lang==='es'?/hora del Este/:/Eastern time/);
    const json=JSON.parse(await get('/ros/timecards','&format=json'));
    assert.equal(json.entries[0].clock_in,'2026-07-01T01:30:00.000Z');
  }
});
