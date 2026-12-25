// test/field.measure.page.test.js — the /field/measure page (tool field/measure in src/tools/field-roofr.js) through the real
// app: the JSON view model for no job and for a job with no measure, draw → save → totals over POST, a stale save (409) that
// leaves the first save standing, typed totals, request-pitch deduped to one job, Set job location, the CSV route, the job-page
// link, the ia/playbook entries, the CSS block and static checks on public/field-measure.js. Synthetic coordinates only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-measure-page-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const G = await import('../src/field/geometry.js');
const R = await import('../src/tools/field-roofr.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { location_name = null } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_name) VALUES (?,?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`, location_name]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Page Roof' });
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/field/measure?format=json&project=${projectId}${extra}`;
  const read = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = payload => b.post(url(), payload);
  const must = async payload => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope, job, b, read, act, must };
}
const O = [-84.29, 37.75];
const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6, pitch_source: 'drawn' };
const N = { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6, pitch_source: 'drawn' };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
const NO_MEASURE = 'No measure on this job yet. Start measure to draw the roof on KyFromAbove imagery, or Type totals for a roof outside Kentucky coverage.';
const NOTICE = 'This job has no location yet — pan to the roof and press Set job location.';

test('fence runs save on their own job, export an open-line diagram and reject stale or cross-project changes', async () => {
  const a = await tenant('fence-owner@example.com');
  const outsider = await tenant('fence-other@example.com');
  const entry = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}&mode=fence`);
  assert.match(entry.body, /id="fence-map"/);
  const path = `&job=${a.job.id}&mode=fence`;
  const fresh = await a.read(path);
  assert.deepEqual(fresh.extra.fence.runs, []);
  const save = (revision, runs) => a.act({ mode: 'fence', action: 'save-fence', job_id: a.job.id, revision, runs: JSON.stringify(runs), total_ft: 99999 });
  const runs = [[O, off(30, 0), off(30, 40)], [off(50, 10), off(50, 30)]];
  const first = await save(0, runs);
  assert.equal(first.statusCode, 200, first.body);
  const saved = (await a.read(path)).extra.fence;
  near(saved.total_ft, 90, 0.05, 'open runs total');
  assert.deepEqual(saved.runs, runs);
  const moved = [[O, off(15, 0)], runs[1]];
  assert.equal((await save(saved.revision, moved)).statusCode, 200);
  assert.equal((await save(saved.revision, runs)).statusCode, 409);
  assert.equal((await save(saved.revision + 1, [[[181,0], O]])).statusCode, 400);
  near((await a.read(path)).extra.fence.total_ft, 35, 0.05, 'moved vertex');
  const pdfPath = `/field/fence/${a.job.id}.pdf?project=${a.projectId}`;
  const pdf = await a.b.get(pdfPath);
  assert.equal(pdf.statusCode, 200, pdf.body);
  assert.match(pdf.headers['content-type'], /application\/pdf/);
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  assert.ok((await PDFDocument.load(pdf.rawPayload)).getPageCount() >= 1);
  assert.equal((await outsider.b.get(`/field/measure?format=json&project=${outsider.projectId}&job=${a.job.id}&mode=fence`)).statusCode, 404);
  assert.equal((await outsider.b.get(pdfPath)).statusCode, 404);
  assert.equal((await a.b.get(`/field/fence/${outsider.job.id}.pdf?project=${a.projectId}`)).statusCode, 404);
});

test('no job: pick-a-job list with source; a job with no measure: honest empty state, imagery block, market centre with the notice', async () => {
  const a = await tenant('mp1@example.com', { location_name: 'Richmond, Kentucky, United States' });
  const none = await a.read();
  assert.equal(none.state, 'ok'); assert.equal(none.view, 'field-measure'); assert.equal(none.extra.job, null);
  assert.ok(none.extra.recent.some(j => j.id === a.job.id)); assert.ok(none.source.name && none.source.fetchedAt);
  const page = await a.read(`&job=${a.job.id}`);
  assert.equal(page.state, 'empty'); assert.equal(page.message, NO_MEASURE);
  assert.equal(page.extra.job.id, a.job.id); assert.deepEqual(page.extra.measures, []); assert.equal(page.extra.measure, null); assert.equal(page.extra.urls, null);
  assert.deepEqual(page.extra.imagery, { tiles: '/field/imagery/{z}/{x}/{y}.jpg?s=ky', tileSize: 256, attribution: 'Imagery: KyFromAbove', min_z: 15, max_z: 21, id: 'kyraster:Ky_KYAPED_Phase3_3IN_WGS84WM', lidar: true });
  assert.deepEqual(page.extra.center, { lng: -84.2947, lat: 37.7479, zoom: 18, from: 'market', notice: NOTICE });
  assert.deepEqual(page.extra.limits, { pitch_min: 0, pitch_max: 18, snap_ft: 0.5 });
  assert.deepEqual(page.extra.edge_types, G.EDGE_TYPES); assert.deepEqual(page.extra.measure_keys, G.MEASURE_KEYS);
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Squares', '—'], ['Roof area (sq ft)', '—'], ['Predominant pitch', '—'], ['Facets', '—']]);
  assert.match(page.source.name, /KyFromAbove/);
  const html = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Start measure/); assert.match(html.body, /Type totals/); assert.ok(html.body.includes(NO_MEASURE));
  assert.deepEqual(R.measureCenter({ lat: null, lng: null }, { location_name: 'Denver, Colorado' }), { lng: -84.39, lat: 37.9, zoom: 15, from: 'default', notice: NOTICE });
  assert.deepEqual(R.measureCenter({ lat: '38.1', lng: '-84.5' }, {}), { lng: -84.5, lat: 38.1, zoom: 20, from: 'job', notice: null });
  assert.equal(R.measureCenter({ lat: null, lng: null }, { location_name: 'Lexington, Kentucky' }).lat, 38.0406);
});

test('draw → save over POST → totals; the page opens the newest measure with the map, import map and data; finalize renders the PDF', async () => {
  const a = await tenant('mp2@example.com');
  const made = await a.must({ action: 'create', job_id: a.job.id });
  assert.deepEqual([made.source, made.revision, made.status], ['draw', 1, 'draft']);
  const saved = await a.must({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S, N], edges: [] });
  assert.equal(saved.revision, 2); near(saved.totals.squares, 13.42, 0.01);
  const rakes = saved.edges.filter(e => e.facet_ids.length === 1 && Math.abs(e.length_ft - 15) < 0.05).map(e => ({ id: e.id, type: 'rake' }));
  const tagged = await a.must({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 2, facets: saved.facets, edges: rakes });
  near(tagged.totals.rake_ft, 67.08, 0.1); near(tagged.totals.eave_ft, 80, 0.05); assert.equal(tagged.revision, 3);
  const page = await a.read(`&job=${a.job.id}`);
  assert.equal(page.state, 'ok'); assert.equal(page.extra.measure.id, made.id, 'the newest measure opens by default'); assert.equal(page.extra.measure.revision, 3);
  near(page.kpis[0].value, 13.42, 0.01); assert.match(String(page.kpis[1].value), /^1,34[12]$/); assert.equal(page.kpis[2].value, '6/12'); assert.equal(page.kpis[3].value, 2);
  assert.equal(page.verdict.label, 'UNVERIFIED'); assert.equal(page.extra.read_only, false);
  assert.deepEqual(page.extra.urls, { pdf: `/field/measure/${made.id}.pdf?project=${a.projectId}`, csv: `/field/measure/${made.id}.csv?project=${a.projectId}` });
  assert.deepEqual(page.tables.map(t => t.title), ['Totals', 'Waste']);
  assert.deepEqual(page.tables[0].rows.map(r => r.key), G.MEASURE_KEYS);
  assert.ok(page.tables[1].rows.some(r => r.note === 'recommended'));
  const html = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /<script type="importmap">/);
  assert.match(html.body, /"maplibre-gl":\s*"\/static\/vendor\/maplibre-gl\.mjs\?v=[^"]+"/);
  assert.match(html.body, /"terra-draw":\s*"\/static\/vendor\/terra-draw\.module\.js\?v=[^"]+"/);
  assert.match(html.body, /"terra-draw-maplibre-gl-adapter":\s*"\/static\/vendor\/terra-draw-maplibre-gl-adapter\.module\.js\?v=[^"]+"/);
  assert.match(html.body, /<script type="module" src="\/static\/field-measure\.js\?v=[^"]+"><\/script>/);
  assert.match(html.body, /href="\/static\/vendor\/maplibre-gl\.css\?v=[^"]+"/);
  assert.match(html.body, /UNVERIFIED —/); assert.match(html.body, /Report PDF/);
  assert.doesNotMatch(html.body, /(unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)[^"']*(maplibre|terra-draw)/);
  const blob = html.body.match(/<script type="application\/json" id="measure-data">([\s\S]*?)<\/script>/);
  assert.ok(blob, 'the page carries its data block');
  const data = JSON.parse(blob[1]);
  assert.equal(data.start_tool, 'lines');
  assert.equal(data.measure.id, made.id); assert.equal(data.measure.revision, 3); assert.equal(data.measure.facets.length, 2);
  assert.equal(data.imagery.tiles, '/field/imagery/{z}/{x}/{y}.jpg?s=ky'); assert.equal(data.read_only, false);
  const fin = await a.must({ action: 'finalize', job_id: a.job.id, measure_id: made.id, revision: 3 });
  assert.equal(fin.status, 'final'); assert.equal(fin.pdf_path, `${a.workspaceId}/${a.job.job_code}/Measure-${made.id}.pdf`);
  const done = await a.read(`&job=${a.job.id}&measure=${made.id}`);
  assert.equal(done.extra.read_only, true);
});

test('fixtures that must fail over HTTP: stale save 409 (first save stands), bow-tie 400, unknown action 400, another tenant 404', async () => {
  const a = await tenant('mp3@example.com');
  const made = await a.must({ action: 'create', job_id: a.job.id });
  await a.must({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S], edges: [] });
  const stale = await a.act({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S, N], edges: [] });
  assert.equal(stale.statusCode, 409); assert.match(stale.json().error, /^This measure changed\. Reload before saving\.$/);
  const page = await a.read(`&job=${a.job.id}&measure=${made.id}`);
  assert.equal(page.extra.measure.facets.length, 1); assert.equal(page.extra.measure.revision, 2, 'the stale save wrote nothing');
  const bow = { ...S, id: 'f1e2d3c4-0000-4000-8000-00000000000b', ring: [O, off(40, 30), off(40, 0), off(0, 30)] };
  const crossed = await a.act({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 2, facets: [bow], edges: [] });
  assert.equal(crossed.statusCode, 400); assert.match(crossed.json().error, /Facet 1 crosses itself/);
  assert.equal((await a.act({ action: 'nope' })).statusCode, 400);
  const b = await tenant('mp3b@example.com');
  assert.equal((await b.b.get(`/field/measure?format=json&project=${b.projectId}&job=${a.job.id}`)).statusCode, 404);
  assert.equal((await b.b.get(`/field/measure?format=json&project=${b.projectId}&job=${b.job.id}&measure=${made.id}`)).statusCode, 404);
  assert.equal((await b.act({ action: 'save', job_id: b.job.id, measure_id: made.id, revision: 2, facets: [S], edges: [] })).statusCode, 404);
  assert.equal((await b.b.get(`/field/measure/${made.id}.csv`)).statusCode, 404);
});

test('typed totals over POST, the CSV route, request-pitch deduped to one job, Set job location moves the centre', async () => {
  const a = await tenant('mp4@example.com');
  const m = await a.must({ action: 'create', job_id: a.job.id, source: 'manual' });
  const typed = await a.must({ action: 'manual', job_id: a.job.id, measure_id: m.id, revision: 1, area_sqft: '2500', eave_ft: '120', rake_ft: '60', ridge_ft: '40', pitch: '7' });
  assert.equal(typed.source, 'manual'); assert.equal(typed.totals.squares, 25); assert.equal(typed.totals.predominant_pitch, '7/12');
  assert.equal((await a.act({ action: 'manual', job_id: a.job.id, measure_id: m.id, revision: 1, squares: '3' })).statusCode, 409);
  const csv = await a.b.get(`/field/measure/${m.id}.csv`);
  assert.equal(csv.statusCode, 200); assert.match(csv.headers['content-type'], /^text\/csv/);
  assert.equal(csv.headers['content-disposition'], `attachment; filename="Measure-${m.id}.csv"`);
  assert.equal(csv.body.split('\n')[0], G.MEASURE_KEYS.join(',')); assert.match(csv.body.split('\n')[1], /^2500,25,120,60,40,/);
  assert.equal((await app.inject({ url: `/field/measure/${m.id}.csv`, headers: { accept: 'application/json' } })).statusCode, 401);
  assert.equal((await app.inject({ url: `/field/measure/${m.id}.csv` })).statusCode, 302, 'a browser without a session goes to /login (app-level, same as the PDF route)');
  const d = await a.must({ action: 'create', job_id: a.job.id });
  await a.must({ action: 'save', job_id: a.job.id, measure_id: d.id, revision: 1, facets: [S, N], edges: [] });
  const p1 = await a.must({ action: 'request-pitch', job_id: a.job.id, measure_id: d.id });
  const p2 = await a.must({ action: 'request-pitch', job_id: a.job.id, measure_id: d.id });
  assert.equal(p1.job_id, p2.job_id); assert.equal(p1.state, 'queued');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field/measure-pitch'")).n), 1);
  const pg = await a.read(`&job=${a.job.id}&measure=${d.id}`);
  assert.deepEqual([pg.extra.pitch.job_id, pg.extra.pitch.state], [p1.job_id, 'queued']);
  await a.must({ action: 'set-location', job_id: a.job.id, lat: '37.7501', lng: '-84.2899' });
  const moved = await a.read(`&job=${a.job.id}`);
  assert.deepEqual([moved.extra.center.from, moved.extra.center.lat, moved.extra.center.lng, moved.extra.center.notice], ['job', 37.7501, -84.2899, null]);
  assert.equal((await a.act({ action: 'set-location', job_id: a.job.id, lat: '91', lng: '1' })).statusCode, 400);
});

test('the job page links to Measure; ia, the tool loader and the playbook know field/measure', async () => {
  const a = await tenant('mp5@example.com');
  const html = await a.b.get(`/field/job?project=${a.projectId}&job=${a.job.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, new RegExp(`<a href="/field/measure\\?project=${a.projectId}&amp;job=${a.job.id}"[^>]*>Measure</a>`));
  const { allTools } = await import('../src/ia.js');
  const slugs = allTools().filter(t => t.toolkit === 'field').map(t => t.slug);
  assert.equal(slugs.indexOf('measure'), slugs.indexOf('job') + 1, 'Measure sits right after Job');
  assert.ok(fs.readFileSync(new URL('../src/tools/index.js', import.meta.url), 'utf8').includes("'field-roofr'"));
  assert.ok(fs.readFileSync(new URL('../scripts/check-playbook.mjs', import.meta.url), 'utf8').includes("'field-roofr'"));
  const pb = JSON.parse(fs.readFileSync(new URL('../data/playbook.json', import.meta.url), 'utf8'));
  const e = pb.tools['field/measure'];
  assert.ok(e); assert.equal(e.handler_file, 'src/tools/field-roofr.js'); assert.equal(e.path, '/field/measure');
  assert.deepEqual(e.agent.read_fields.kpis, ['Measures', 'Final', 'Drafts', 'Squares', 'Roof area (sq ft)', 'Reports on this job', 'Predominant pitch', 'Facets']);
  assert.doesNotMatch(JSON.stringify(e), /TODO/);
  assert.equal(pb.tool_count, allTools().length);
});

test('roofr CSS for the measure page sits under the one marker and uses tokens only', () => {
  const css = fs.readFileSync(new URL('../public/skin-field.css', import.meta.url), 'utf8');
  assert.equal(css.split('/* roofr */').length, 2, 'exactly one /* roofr */ marker (plan 1 may have added it first)');
  const block = css.slice(css.indexOf('/* roofr */'));
  assert.match(block, /\.roofr-measure-map\s*\{[^}]*height/);
  assert.match(block, /\.roofr-unverified\s*\{[^}]*var\(--bad\)/);
  assert.match(block, /\.roofr-badge-lidar\s*\{[^}]*var\(--good\)/);
  assert.match(block, /\.roofr-badge-unverified\s*\{[^}]*var\(--warn\)/);
  for (const t of G.EDGE_TYPES) assert.match(block, new RegExp(`--roofr-${t}:\\s*var\\(--`), `token --roofr-${t}`);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no color literal');
});

test('public/field-measure.js: one state object, at most 600 lines, vendored imports only, the contract tile source; files are served as JavaScript', async () => {
  const src = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  assert.ok(src.split('\n').length <= 600, `${src.split('\n').length} lines`);
  assert.equal((src.match(/^const state = \{/gm) || []).length, 1);
  for (const m of ["from 'maplibre-gl'", "from 'terra-draw'", "from 'terra-draw-maplibre-gl-adapter'", "from './field-geometry.js'"]) assert.ok(src.includes(m), m);
  assert.doesNotMatch(src, /https?:\/\//, 'no absolute URL: no CDN, no third-party tiles');
  assert.doesNotMatch(src, /google/i, 'Google never under a drawing');
  assert.match(src, /tileSize: 256/); assert.match(src, /Imagery: KyFromAbove/); assert.match(src, /Imagery unavailable — use manual entry/);
  assert.match(src, /'X-CSRF-Token': csrf\(\)/);
  for (const f of ['/static/field-measure.js', '/static/field-geometry.js', '/static/vendor/maplibre-gl.mjs', '/static/vendor/maplibre-gl-shared.mjs', '/static/vendor/terra-draw.module.js', '/static/vendor/terra-draw-maplibre-gl-adapter.module.js']) {
    const r = await app.inject({ url: f });
    assert.equal(r.statusCode, 200, f); assert.match(String(r.headers['content-type']), /javascript/, f);
  }
});

// ---- added for the role ruling (ledger: view needs jobs.view, every measure action needs jobs.edit) ----
// r12 (2026-10-06): the default Crew role is assigned-only since migration 119 (BUG-002), so a Crew fixture is assigned
// to the job (assignTo) before it can see it; an unassigned Crew login gets the same 404 as a missing job.
async function memberIn(a, email, { role = 'member', fieldRole = null, assignTo = null } = {}) {
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', role]);
  if (fieldRole) {
    await team.seedDefaultRoles(a.scope);
    let r = (await team.listRoles(a.scope)).find(x => x.name === fieldRole.name);
    if (!r) r = await team.createRole(a.scope, fieldRole);
    await team.setUserRole(a.scope, { user_id: u.insertId, role_id: r.id });
  }
  if (assignTo) await team.assign(a.scope, { job_id: assignTo, user_id: u.insertId, role_label: 'crew' });
  return createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
}

test('roles (fixtures that must fail): Crew (jobs.view, no jobs.edit) can view but every measure action is 403; a viewer cannot save; no jobs.view → 403 page', async () => {
  const a = await tenant('mp6@example.com');
  const made = await a.must({ action: 'create', job_id: a.job.id });
  const crew = await memberIn(a, 'mp6-crew@example.com', { fieldRole: { name: 'Crew' }, assignTo: a.job.id });
  const url = `/field/measure?format=json&project=${a.projectId}`;
  const stranger = await memberIn(a, 'mp6-crew2@example.com', { fieldRole: { name: 'Crew' } });
  assert.equal((await stranger.get(`${url}&job=${a.job.id}`)).statusCode, 404, 'an unassigned Crew login does not see the job (assigned-only)');
  const view = await crew.get(`${url}&job=${a.job.id}`);
  assert.equal(view.statusCode, 200, view.body); assert.equal(view.json().extra.measure.id, made.id);
  for (const payload of [
    { action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S], edges: [] },
    { action: 'create', job_id: a.job.id },
    { action: 'manual', job_id: a.job.id, measure_id: made.id, revision: 1, squares: '3' },
    { action: 'finalize', job_id: a.job.id, measure_id: made.id, revision: 1 },
    { action: 'request-pitch', job_id: a.job.id, measure_id: made.id },
    { action: 'set-location', job_id: a.job.id, lat: '37.75', lng: '-84.29' },
  ]) {
    const r = await crew.post(url, payload);
    assert.equal(r.statusCode, 403, `${payload.action}: ${r.body}`); assert.match(r.json().error, /jobs\.edit/);
  }
  const after = await a.read(`&job=${a.job.id}&measure=${made.id}`);
  assert.deepEqual([after.extra.measure.revision, after.extra.measures.length, after.extra.job.lat], [1, 1, null], 'a refused write changes nothing');
  const viewer = await memberIn(a, 'mp6-viewer@example.com', { role: 'viewer' });
  assert.equal((await viewer.post(url, { action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S], edges: [] })).statusCode, 403);
  const blind = await memberIn(a, 'mp6-blind@example.com', { fieldRole: { name: 'Timekeeper', permissions: ['time.edit'] } });
  const no = await blind.get(`${url}&job=${a.job.id}`);
  assert.equal(no.statusCode, 403); assert.match(no.json().message, /jobs\.view/);
  assert.doesNotMatch(no.body, /"facets"/);
  const lead = await memberIn(a, 'mp6-lead@example.com', { fieldRole: { name: 'Crew lead' } });
  assert.equal((await lead.post(url, { action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S], edges: [] })).statusCode, 200, 'Crew lead holds jobs.edit and needs no money.edit');
});

test('job geocoding: a geocoder that answers centres on the job; one that throws or is absent falls back to the market with the notice', async () => {
  const a = await tenant('mp7@example.com', { location_name: 'Lexington, Kentucky' });
  const keep = R.measurePageDeps.geocoder;
  try {
    const calls = [];
    R.measurePageDeps.geocoder = async () => async (scope, jobId) => { calls.push([scope.workspaceId, jobId]); return { lat: 37.7601, lng: -84.3001 }; };
    const hit = await a.read(`&job=${a.job.id}`);
    assert.deepEqual([hit.extra.center.from, hit.extra.center.lat, hit.extra.center.lng, hit.extra.center.notice], ['job', 37.7601, -84.3001, null]);
    assert.deepEqual(calls, [[a.workspaceId, a.job.id]]);
    R.measurePageDeps.geocoder = async () => async () => { throw new Error('geocoder down'); };
    const down = await a.read(`&job=${a.job.id}`);
    assert.deepEqual([down.extra.center.from, down.extra.center.lat, down.extra.center.notice], ['market', 38.0406, NOTICE]);
    R.measurePageDeps.geocoder = async () => null;
    assert.equal((await a.read(`&job=${a.job.id}`)).extra.center.from, 'market');
  } finally { R.measurePageDeps.geocoder = keep; }
  const real = await R.measurePageDeps.geocoder();
  assert.ok(real === null || typeof real === 'function', 'the guarded import never throws');
});

test('an address that only matches its area: the map opens there with a notice, no pin is saved', async () => {
  const a = await tenant('mp8@example.com', { location_name: 'Lexington, Kentucky' });
  const keep = R.measurePageDeps.geocoder;
  try {
    R.measurePageDeps.geocoder = async () => async () => ({ ok: false, reason: 'approximate', near: { lat: 37.71, lng: -84.31 } });
    const page = await a.read(`&job=${a.job.id}`);
    assert.deepEqual([page.extra.center.from, page.extra.center.lat, page.extra.center.lng, page.extra.center.zoom], ['address', 37.71, -84.31, 19]);
    assert.match(page.extra.center.notice, /Set job location/);
    assert.equal(page.extra.job.lat, null, 'the area of an address is not a pin');
    assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [a.job.id])).lat, null);
  } finally { R.measurePageDeps.geocoder = keep; }
});

test('find-address: an exact match sets the job pin; the area alone moves the map only; no match and a blank box say so', async () => {
  const a = await tenant('mp9@example.com', { location_name: 'Lexington, Kentucky' });
  const keep = R.measurePageDeps.lookup;
  const answers = { '100 Main St, Richmond, KY': { lat: 37.75, lng: -84.29, precision: 'rooftop' }, 'Main St, Richmond, KY': { lat: 37.74, lng: -84.28, precision: 'approximate' } };
  try {
    R.measurePageDeps.lookup = async address => answers[address] || null;
    assert.equal((await a.act({ action: 'find-address', job_id: a.job.id, address: '  ' })).statusCode, 400);
    assert.equal((await a.act({ action: 'find-address', job_id: a.job.id, address: 'Nowhere' })).statusCode, 404);
    assert.equal((await a.act({ action: 'find-address', job_id: a.job.id, address: 'Main St, Richmond, KY' })).statusCode, 409, 'from the plain form the area alone is refused');
    const area = await a.must({ action: 'find-address', job_id: a.job.id, address: 'Main St, Richmond, KY', on_map: '1' });
    assert.deepEqual([area.exact, area.lat, area.lng], [false, 37.74, -84.28]);
    assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [a.job.id])).lat, null, 'the area never becomes a pin');
    const hit = await a.must({ action: 'find-address', job_id: a.job.id, address: '100 Main St, Richmond, KY' });
    assert.deepEqual([hit.exact, hit.lat, hit.lng], [true, 37.75, -84.29]);
    const moved = await a.read(`&job=${a.job.id}`);
    assert.deepEqual([moved.extra.center.from, moved.extra.center.lat, moved.extra.center.lng], ['job', 37.75, -84.29]);
    R.measurePageDeps.lookup = async () => { throw new Error('geocoder down'); };
    assert.equal((await a.act({ action: 'find-address', job_id: a.job.id, address: '100 Main St, Richmond, KY' })).statusCode, 502);
  } finally { R.measurePageDeps.lookup = keep; }
});

test('the LiDAR pitch job is registered at boot (web app and worker both load src/tools/index.js)', async () => {
  const { jobTypes } = await import('../src/jobs.js');
  assert.ok(jobTypes().includes('field/measure-pitch'), jobTypes().join(','));
  assert.match(fs.readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8'), /import '\.\/tools\/index\.js'/);
  assert.match(fs.readFileSync(new URL('../src/tools/field-roofr.js', import.meta.url), 'utf8'), /import '\.\.\/jobs\/measure-pitch\.js'/);
});

test('Task 7 fix round (fixture that must fail): same workspace, other project → 404 on the PDF and the CSV; the page links carry the project', async () => {
  const a = await tenant('mp8@example.com');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'mp8-two.example']);
  const m = await a.must({ action: 'create', job_id: a.job.id, source: 'manual' });
  await a.must({ action: 'manual', job_id: a.job.id, measure_id: m.id, revision: 1, area_sqft: '2000', pitch: '6' });
  for (const ext of ['pdf', 'csv']) {
    assert.equal((await a.b.get(`/field/measure/${m.id}.${ext}?project=${p2.insertId}`)).statusCode, 404, `${ext}: other project`);
    assert.equal((await a.b.get(`/field/measure/${m.id}.${ext}?project=${a.projectId}`)).statusCode, 200, `${ext}: own project`);
  }
  const page = await a.read(`&job=${a.job.id}`);
  assert.deepEqual(page.extra.urls, { pdf: `/field/measure/${m.id}.pdf?project=${a.projectId}`, csv: `/field/measure/${m.id}.csv?project=${a.projectId}` });
});

test('final-review fix (fixture that must fail): a role without jobs.view gets 403 on the measure PDF and CSV', async () => {
  const a = await tenant('mp9@example.com');
  const m = await a.must({ action: 'create', job_id: a.job.id, source: 'manual' });
  await a.must({ action: 'manual', job_id: a.job.id, measure_id: m.id, revision: 1, area_sqft: '2000', pitch: '6' });
  const blind = await memberIn(a, 'mp9-blind@example.com', { fieldRole: { name: 'Timekeeper', permissions: ['time.edit'] } });
  for (const ext of ['pdf', 'csv']) {
    const r = await blind.get(`/field/measure/${m.id}.${ext}?project=${a.projectId}`);
    assert.equal(r.statusCode, 403, `${ext}: ${r.body}`); assert.match(r.body, /jobs\.view/);
  }
  const crew = await memberIn(a, 'mp9-crew@example.com', { fieldRole: { name: 'Crew' }, assignTo: a.job.id });
  assert.equal((await crew.get(`/field/measure/${m.id}.csv?project=${a.projectId}`)).statusCode, 200, 'Crew holds jobs.view');
  const stranger = await memberIn(a, 'mp9-crew2@example.com', { fieldRole: { name: 'Crew' } });
  assert.equal((await stranger.get(`/field/measure/${m.id}.csv?project=${a.projectId}`)).statusCode, 404, 'an unassigned Crew login gets the missing-measure 404');
});

// ---- Roofr lane 1: the all-jobs measures page and "copy a final measure into a new draft" ----
const M1 = () => import('../src/field/measure.js');

test('no job: the Measurements list shows every measure in this project, newest first, with filters; other workspaces and projects never appear', async () => {
  const M = await M1();
  const a = await tenant('r1-a@example.com'); const b = await tenant('r1-b@example.com');
  const hostile = '<img src=x onerror=alert(1)>';
  const job2 = await field.createJobTx(a.scope, { customer_name: 'Second Roof', address: hostile });
  const m1 = await M.createMeasure(a.scope, { job_id: a.job.id, source: 'manual' });
  const t1 = await M.setManualTotals(a.scope, { id: m1.id, revision: 1, totals: { area_sqft: '2500', pitch: '6' } });
  await M.finalizeMeasure(a.scope, { id: m1.id, revision: t1.revision });
  const m2 = await M.createMeasure(a.scope, { job_id: job2.id, source: 'manual' });
  await M.setManualTotals(a.scope, { id: m2.id, revision: 1, totals: { squares: '18.5' } });
  // Another workspace, and another project in the same workspace.
  await M.createMeasure(b.scope, { job_id: b.job.id });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other brand', 'other-brand.example']);
  const scope2 = { workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId };
  const job3 = await field.createJobTx(scope2, { customer_name: 'Other Brand Roof' });
  await M.createMeasure(scope2, { job_id: job3.id });

  const page = await a.read();
  assert.equal(page.extra.job, null);
  assert.deepEqual(page.extra.all_measures.map(m => m.id), [m2.id, m1.id], 'newest first, this project only');
  const row = page.extra.all_measures.find(m => m.id === m1.id);
  assert.deepEqual([row.job_id, row.job_code, row.status, row.accuracy, row.squares, row.predominant_pitch, row.parent_measure_id], [a.job.id, a.job.job_code, 'final', 'unverified', 25, '6/12', null]);
  assert.ok(!('totals' in row), 'the totals JSON stays server side');
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Measures', 2], ['Final', 1], ['Drafts', 1]]);
  assert.deepEqual((await a.read('&status=final')).extra.all_measures.map(m => m.id), [m1.id]);
  assert.deepEqual((await a.read('&status=draft')).extra.all_measures.map(m => m.id), [m2.id]);
  assert.deepEqual((await a.read('&status=bogus')).extra.all_measures.map(m => m.id), [m2.id, m1.id], 'an unknown status filters nothing');
  assert.deepEqual((await a.read(`&q=${encodeURIComponent(a.job.job_code)}`)).extra.all_measures.map(m => m.id), [m1.id], 'search by job code');
  assert.deepEqual((await a.read('&q=Second')).extra.all_measures.map(m => m.id), [m2.id], 'search by customer');
  assert.deepEqual((await a.read('&q=%25')).extra.all_measures.map(m => m.id), [m2.id, m1.id], 'a wildcard is not a wildcard');
  assert.deepEqual((await b.read()).extra.all_measures.length, 1, 'the other workspace sees only its own');
  // The page is HTML too: output is escaped, and each row links to its job and measure.
  const html = await a.b.get(`/field/measure?project=${a.projectId}`);
  assert.equal(html.statusCode, 200, html.body);
  assert.ok(html.body.includes('Measurements'));
  assert.ok(!html.body.includes(hostile), 'a hostile address is escaped');
  assert.ok(html.body.includes('&lt;img src=x'));
  assert.ok(html.body.includes(`job=${a.job.id}&measure=${m1.id}`));
  // The newest measures are capped.
  assert.equal((await M.listAllMeasures(a.scope, { limit: 1 })).length, 1);
  assert.equal((await M.listAllMeasures(a.scope, { limit: 9999 })).length, 2);
});

test('the Measurements list leaves out jobs in the trash or archived, and an assigned-only Crew login sees only the measures of its jobs', async () => {
  const M = await M1();
  const a = await tenant('r1-c@example.com');
  const mine = await M.createMeasure(a.scope, { job_id: a.job.id });
  const hidden = await field.createJobTx(a.scope, { customer_name: 'Unassigned Roof' });
  const hiddenM = await M.createMeasure(a.scope, { job_id: hidden.id });
  const gone = await field.createJobTx(a.scope, { customer_name: 'Archived Roof' });
  await M.createMeasure(a.scope, { job_id: gone.id });
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE id=?', [gone.id]);
  const trash = await field.createJobTx(a.scope, { customer_name: 'Trashed Roof' });
  await M.createMeasure(a.scope, { job_id: trash.id });
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [trash.id]);
  assert.deepEqual((await a.read()).extra.all_measures.map(m => m.id).sort((x, y) => x - y), [mine.id, hiddenM.id].sort((x, y) => x - y));
  const crew = await memberIn(a, 'r1-crew@example.com', { fieldRole: { name: 'Crew' }, assignTo: a.job.id });
  const r = await crew.get(`/field/measure?format=json&project=${a.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().extra.all_measures.map(m => m.id), [mine.id], 'only the assigned job');
  assert.ok(!r.body.includes('Unassigned Roof'));
});

test('copy over HTTP: a final measure becomes a new draft on the page; a draft is refused; Crew without jobs.edit gets 403 and no row; the toolbar button is only on a final measure', async () => {
  const a = await tenant('r1-d@example.com');
  const made = await a.must({ action: 'create', job_id: a.job.id });
  const saved = await a.must({ action: 'save', job_id: a.job.id, measure_id: made.id, revision: 1, facets: [S, N], edges: [] });
  const bad = await a.act({ action: 'copy', job_id: a.job.id, measure_id: made.id });
  assert.equal(bad.statusCode, 409); assert.match(bad.json().error, /Only a final measure/);
  const draftHtml = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}&measure=${made.id}`);
  assert.ok(!draftHtml.body.includes('id="measure-copy"'), 'no copy button on a draft');
  assert.ok(draftHtml.body.includes('data-cmd="facet-left"') && draftHtml.body.includes('data-cmd="facet-right"'), 'turn-facet buttons on the draw toolbar');
  await a.must({ action: 'finalize', job_id: a.job.id, measure_id: made.id, revision: saved.revision });
  const finalHtml = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}&measure=${made.id}`);
  assert.ok(finalHtml.body.includes('id="measure-copy"'), 'a final measure offers the copy');
  const crew = await memberIn(a, 'r1-crew2@example.com', { fieldRole: { name: 'Crew' }, assignTo: a.job.id });
  const denied = await crew.post(`/field/measure?format=json&project=${a.projectId}`, { action: 'copy', job_id: a.job.id, measure_id: made.id });
  assert.equal(denied.statusCode, 403); assert.match(denied.json().error, /jobs\.edit/);
  assert.equal((await q('SELECT id FROM field_measures WHERE job_id=?', [a.job.id])).length, 1, 'a refused copy made no row');
  const copy = await a.must({ action: 'copy', job_id: a.job.id, measure_id: made.id });
  assert.equal(copy.status, 'draft'); assert.equal(copy.accuracy, 'unverified'); assert.equal(copy.parent_measure_id, made.id);
  const page = await a.read(`&job=${a.job.id}&measure=${copy.id}`);
  assert.equal(page.extra.measure.id, copy.id); assert.equal(page.extra.read_only, false); assert.equal(page.extra.measure.facets.length, 2);
  assert.equal(page.verdict.label, 'UNVERIFIED');
  assert.deepEqual(page.extra.measures.map(m => [m.id, m.parent_measure_id]), [[copy.id, made.id], [made.id, null]]);
  // Another workspace cannot copy it.
  const b = await tenant('r1-e@example.com');
  assert.equal((await b.act({ action: 'copy', job_id: a.job.id, measure_id: made.id })).statusCode, 404);
});

test('public/field-measure.js turns one facet (rotateRing from the shared geometry module) and stays within the page size limit', () => {
  const src = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  assert.match(src, /rotateRing/); assert.match(src, /'turn-left'/); assert.match(src, /'turn-right'/);
  assert.ok(src.split('\n').length <= 600);
  const geo = fs.readFileSync(new URL('../public/field-geometry.js', import.meta.url), 'utf8');
  assert.match(geo, /export function rotateRing/);
});

test('ROS Measure opens a new job-specific flow even with existing work; Classic keeps its list', async () => {
  const { config } = await import('../src/config.js');
  const a = await tenant('measure-ros@example.com');
  const url = '/field/measure?project=' + a.projectId;
  const mode = config.ui.appLibrary;
  try {
    config.ui.appLibrary = true;
    const html = async (qs) => {
      const page = await a.b.get(url + qs);
      assert.equal(page.statusCode, 200, page.body.slice(0, 700));
      return page.body;
    };
    assert.match(await html(''), />New measurement</);
    assert.match(await html('&step=jobs'), /Choose a job/);
    const m = await a.must({ action: 'create', source: 'manual', job_id: a.job.id });
    const job = '&job=' + a.job.id;
    const scopePage = await html(job + '&step=scope');
    assert.match(scopePage, /What are you measuring/);
    assert.ok(scopePage.includes('href="/field/job?project=' + a.projectId + '&amp;job=' + a.job.id + '">‹ Back to this job'));
    assert.match(await html(job + '&step=roof'), /Trace a roof/);
    const drawn = await a.must({ action: 'create', job_id: a.job.id });
    const drawingPage = await html(job + '&measure=' + drawn.id);
    const editor = drawingPage.match(/<script type="application\/json" id="measure-data">([\s\S]*?)<\/script>/);
    assert.ok(editor, 'the guided drawing page contains the roof editor');
    assert.equal(JSON.parse(editor[1]).start_tool, 'polygon');
    assert.match(await html(job + '&measure=' + m.id), /Save and review/);
    await a.must({ action: 'manual', job_id: a.job.id, measure_id: m.id, revision: m.revision, squares: 12 });
    const review = await html(job + '&measure=' + m.id + '&preview=1');
    assert.match(review, /Finish measurement/);
    assert.ok(review.includes('href="/field/job?project=' + a.projectId + '&amp;job=' + a.job.id + '">‹ Back to this job'));
    assert.doesNotMatch(await html(job + '&step=plan'), /Trace a roof/);
    config.ui.appLibrary = false;
    assert.match(await html(''), /Pick a job to measure/);
  } finally { config.ui.appLibrary = mode; }
});
