// test/r11-jobs.small-fixes.test.js — r11 track A (jobs):
//   BUG-045: an exact Job ID search opens the job when exactly one Job ID matches.
//   BUG-046: the app shows "Date Received"; the sheet header "Date Recieved" is untouched for import and sheet sync.
//   BUG-053: a job created without a status gets the workflow's first status (sheet / import rows keep their blank).
//   BUG-056: the geocoder pins only rooftop / range answers; an approximate one is stored as 'approximate', unpinned.
//   BQ-33:   global search covers photo captions and tags, opportunities and invoice numbers, behind job access.
//   BUG-042: the Field Calendar opens the Agenda on a phone (client side; already on main since r10, kept covered).
// Fixture names and addresses are fake. No real geocoder is called: every lookup goes to a fake fetcher.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GEOCODE_ENABLED = '0'; // nothing geocodes in the background
delete process.env.GOOGLE_MAPS_API_KEY;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const org = await import('../src/field/jobs-org.js');
const store = await import('../src/field/store.js');
const imp = await import('../src/field/import.js');
const { globalSearch } = await import('../src/crm/contacts-extra.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, read, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS small' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'small.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function crewOf(t) {
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: crewRole.id });
  return { userId: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}

test('BUG-045: exactly one exact Job ID match opens the job; a partial term still lists', async () => {
  const t = await tenant();
  const a = await t.must('board', { action: 'create', customer_name: 'Mabel Main', address: '1 Fake St', job_code: '26-03-Main' });
  await t.must('board', { action: 'create', customer_name: 'Mainor Two', address: '2 Fake St', job_code: '26-04-Mainor' });
  const html = await t.b.get(`/field/search?project=${t.projectId}&q=26-03-main`);
  assert.equal(html.statusCode, 302, 'a browser is sent to the job');
  assert.equal(html.headers.location, `/field/job?project=${t.projectId}&job=${a.id}`);
  const json = await t.read('search', '&q=26-03-Main');
  assert.equal(json.extra.exact_job, `/field/job?project=${t.projectId}&job=${a.id}`);
  const partial = await t.b.get(`/field/search?project=${t.projectId}&q=Main`);
  assert.equal(partial.statusCode, 200, 'a partial term shows the list');
});

test('BUG-046: Job page and calendar say "Date Received"; the sheet header spelling still imports', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Rhea Received', address: '1 Fake St' });
  const page = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(page.body, /Date Received/);
  assert.doesNotMatch(page.body, /Recieved/);
  const cal = await t.read('calendar', '&view=agenda&kind=milestone');
  assert.ok(!JSON.stringify(cal).includes('Recieved'));
  assert.ok(JSON.stringify(cal).includes('Date Received'));
  assert.equal(cal.extra.milestone_labels.date_received, 'Date Received');
  assert.ok(!cal.extra.events.some(e => e.id === job.id + ':date_received'), 'the intake date stays off the agenda');
  // The Roofing Books header keeps working in the importer.
  const csv = 'Status,Date Recieved,Job ID,Customer Name\nSold,9/1/2026,26-50-Oldsheet,Olive Oldsheet';
  const rep = await imp.applySheetImport(t.scope, { tab: 'master', csv });
  assert.equal(rep.counts.create, 1);
  assert.equal(store.fmtDate((await one("SELECT date_received FROM field_jobs WHERE job_code='26-50-Oldsheet'")).date_received), '2026-09-01');
});

test('BUG-053: a blank or missing status takes the workflow\'s first status; a sheet import keeps its blank', async () => {
  const t = await tenant();
  const a = await t.must('board', { action: 'create', customer_name: 'Bea Blank', address: '1 Fake St', status: '' });
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [a.id])).status, 'Needs Bid');
  // A workflow whose first status is not Needs Bid.
  const boards = await import('../src/field/boards.js');
  const wf = await boards.createWorkflow(t.scope, { name: 'Service', statuses: 'Call received\nVisit\nDone' }).catch(() => null);
  if (wf) {
    const rows = await boards.listWorkflows(t.scope);
    const w = rows.find(x => x.name === 'Service');
    if (w && w.statuses.length) {
      const b = await t.must('board', { action: 'create', customer_name: 'Cal Custom', address: '2 Fake St', workflow_id: String(w.id) });
      assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [b.id])).status, w.statuses[0].label);
    }
  }
  const board = await t.read('board');
  assert.ok(!board.extra.columns.some(c => c.label === 'No status'), 'no "No status" column for app-made jobs');
  // The importer: a blank Status follows its own Completed-date rule, not this default.
  const csv = 'Status,Date Completed,Job ID,Customer Name\n,9/3/2026,26-60-Done,Dora Done';
  await imp.applySheetImport(t.scope, { tab: 'master', csv });
  assert.equal((await one("SELECT status FROM field_jobs WHERE job_code='26-60-Done'")).status, 'Completed');
});

test('BUG-056: Google and Nominatim answers pin only at rooftop / range precision; approximate is stored, not pinned', async () => {
  // Pure precision rules.
  assert.equal(org.googlePrecision('ROOFTOP'), 'rooftop');
  assert.equal(org.googlePrecision('RANGE_INTERPOLATED'), 'range');
  assert.equal(org.googlePrecision('GEOMETRIC_CENTER'), 'approximate');
  assert.equal(org.googlePrecision('APPROXIMATE'), 'approximate');
  assert.equal(org.nominatimPrecision({ category: 'building', type: 'yes', place_rank: 30 }), 'rooftop');
  assert.equal(org.nominatimPrecision({ category: 'place', type: 'house', place_rank: 30 }), 'rooftop');
  assert.equal(org.nominatimPrecision({ category: 'highway', type: 'residential', place_rank: 26 }), 'approximate');
  assert.equal(org.nominatimPrecision({ category: 'place', type: 'town', place_rank: 16 }), 'approximate');
  const t = await tenant();
  const fake = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  const job = await t.must('board', { action: 'create', customer_name: 'Gus Geo', address: '0 Test St, Richmond KY' });
  // Google (a fake key and a fake fetcher: nothing leaves the machine).
  process.env.GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
  try {
    const approx = await org.geocodeJob(t.scope, job.id, { fetcher: fake({ status: 'OK', results: [{ geometry: { location: { lat: 37.74, lng: -84.29 }, location_type: 'GEOMETRIC_CENTER' } }] }) });
    assert.equal(approx.reason, 'approximate');
    assert.deepEqual(approx.near, { lat: 37.74, lng: -84.29 }, 'the area is handed back for the map, never stored as a pin');
    let row = await one('SELECT lat, lng, geocoded_at, geocode_precision FROM field_jobs WHERE id=?', [job.id]);
    assert.equal(row.lat, null); assert.equal(row.lng, null);
    assert.equal(row.geocode_precision, 'approximate');
    assert.ok(row.geocoded_at, 'stamped, so it is not retried on every view');
    assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND said LIKE 'Geocoding found only an approximate location%'", [job.id]));
    const roof = await org.geocodeJob(t.scope, job.id, { fetcher: fake({ status: 'OK', results: [{ geometry: { location: { lat: 37.741234, lng: -84.291234 }, location_type: 'ROOFTOP' } }] }) });
    assert.equal(roof.ok, true);
    row = await one('SELECT lat, lng, geocode_precision FROM field_jobs WHERE id=?', [job.id]);
    assert.equal(Number(row.lat), 37.741234);
    assert.equal(row.geocode_precision, 'rooftop');
  } finally { delete process.env.GOOGLE_MAPS_API_KEY; }
  // Nominatim (no key): a street centre is approximate.
  org.clearGeocodeCache();
  const job2 = await t.must('board', { action: 'create', customer_name: 'Nina Nom', address: '5 Nowhere Rd, Testville KY' });
  const nom = await org.geocodeJob(t.scope, job2.id, { fetcher: fake([{ lat: '37.7', lon: '-84.3', category: 'highway', type: 'residential', place_rank: 26 }]), sleep: async () => {} });
  assert.equal(nom.reason, 'approximate');
  assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [job2.id])).lat, null);
  // The map shows no pin for the approximate job.
  const map = await t.read('map');
  assert.ok(!map.extra.pins.some(p => Number(p.id) === job2.id));
});

test('BQ-33: search finds photo captions and tags, deals and invoice numbers; a Crew login only those on its jobs', async () => {
  const t = await tenant();
  const crew = await crewOf(t);
  const a = await t.must('board', { action: 'create', customer_name: 'Ada Assigned', address: '1 Fake St' });
  const b = await t.must('board', { action: 'create', customer_name: 'Bo Other', address: '2 Fake St' });
  await t.must('job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });
  for (const [j, cap] of [[a, 'Skylight flashing cracked'], [b, 'Skylight curb rotten']]) {
    await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, caption) VALUES (?,?,?,UUID(),'damage',?)", [t.workspaceId, t.projectId, j.id, cap]);
  }
  // A tag on job B's photo only.
  const pb = await one('SELECT id FROM field_photos WHERE job_id=?', [b.id]);
  const tag = await q("INSERT INTO field_tags (workspace_id, project_id, name) VALUES (?,?,'hailzone')", [t.workspaceId, t.projectId]).catch(() => null);
  if (tag) await q('INSERT INTO field_photo_tags (photo_id, tag_id) VALUES (?,?)', [pb.id, tag.insertId]);
  // A/R lines with invoice numbers and a deal on each job.
  await t.must('job', { action: 'add-ar', job_id: a.id, amount: '100', invoice_no: 'INV-5501' });
  await t.must('job', { action: 'add-ar', job_id: b.id, amount: '200', invoice_no: 'INV-5502' });
  const ca = await one('SELECT contact_id FROM field_jobs WHERE id=?', [a.id]);
  const pipe = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,'Sales')", [t.workspaceId, t.projectId]).catch(() => null);
  const stage = pipe ? await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'New',1,'open')", [t.workspaceId, pipe.insertId]).catch(() => null) : null;
  let dealA = null; let dealB = null;
  if (stage) {
    dealA = await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents) VALUES (?,?,?,?,'Skylight reroof',50000)", [t.workspaceId, t.projectId, ca.contact_id, stage.insertId]);
    dealB = await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents) VALUES (?,?,?,?,'Skylight swap',70000)", [t.workspaceId, t.projectId, ca.contact_id, stage.insertId]);
    await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [dealA.insertId, a.id]);
  }
  // Owner: everything.
  const own = await globalSearch(t.scope, 'Skylight');
  assert.equal(own.photos.length, 2);
  if (stage) assert.equal(own.opportunities.length, 2);
  assert.deepEqual((await globalSearch(t.scope, 'INV-550')).invoices.map(i => i.number).sort(), ['INV-5501', 'INV-5502']);
  if (tag) assert.equal((await globalSearch(t.scope, 'hailzone')).photos.length, 1, 'tag names are searched');
  // Crew: only job A's photo, deal and invoice; nothing of job B anywhere in the reply.
  const body = await crew.read('search', '&q=Skylight');
  assert.deepEqual(body.extra.photos.map(p => Number(p.job_id)), [a.id]);
  if (stage) assert.deepEqual(body.extra.opportunities.map(o => o.title), ['Skylight reroof']);
  const inv = await crew.read('search', '&q=INV-550');
  assert.deepEqual(inv.extra.invoices.map(i => i.number), ['INV-5501']);
  for (const r of [body, inv, await crew.read('search', '&q=hailzone'), await crew.read('search', '&q=Bo Other')]) {
    const { q: _q, ...rest } = r.extra; const text = JSON.stringify(rest);
    assert.ok(!text.includes(b.job_code) && !text.includes('Bo Other') && !text.includes('curb rotten') && !text.includes('INV-5502'), `no job B data: ${text.slice(0, 200)}`);
  }
  // Without money.view no amounts come back.
  assert.ok(inv.extra.invoices.every(i => i.total_cents == null));
  const html = await t.b.get(`/field/search?project=${t.projectId}&q=Skylight`);
  assert.match(html.body, /<h3>Photos/);
});

test('BUG-042: the Field Calendar picks the Agenda on a phone when no view was asked for', async () => {
  const t = await tenant();
  const html = await t.b.get(`/field/calendar?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /matchMedia\('\(max-width: 768px\)'\)/);
  assert.match(html.body, /searchParams\.set\('view', 'agenda'\)/);
});
