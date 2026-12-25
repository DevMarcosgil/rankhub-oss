// Estimator aerial photo (Dec 15, 2026): the public estimator's "Your buildings" step showed a broken
// image for 2404 Sir Barton Way while the ROS measure tool rendered the same address fine. Root cause:
// aerialJpeg bailed when the submission's job had no stored pin, and submitEstimate only stored the
// looked-up pin in the no_area + auto-measure branch — a typed-footprint submission (the common path)
// never got coordinates. Real app, real test database; the geocoder and the imagery fetch are fakes.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-aerial-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.ESTIMATOR_AUTO_MEASURE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); delete process.env.GEOCODE_ENABLED; });
beforeEach(resetTables);

const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const PIN = { lat: 37.7479, lng: -84.2947, precision: 'rooftop' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Fixture Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `crr-${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId, workspaceId, userId };
}
const anon = () => createBrowser(app);
const key = () => crypto.randomUUID();
const lead = (over = {}) => ({ request_key: key(), name: 'Fixture Homeowner', email: `h${crypto.randomBytes(3).toString('hex')}@homes.example`, phone: '555-0100', address: ADDRESS, material: 'tpo', pitch_band: 'low', stories: '1', ...over });
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
async function typedLink(t) {
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  await E.saveFlow(t.scope, { id: l.id, typed_footprint: '1' });
  return { l, est: await E.estimatorByToken(l.token) };
}
function captureErrors() {
  const lines = [];
  const real = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  return { lines, restore: () => { console.error = real; } };
}
const jpegResponse = () => ({ ok: true, status: 200, arrayBuffer: async () => JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.byteLength) });
const jobOf = async (t, requestKey) => {
  const sub = await one('SELECT job_id FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND request_key=?', [t.workspaceId, t.pid, requestKey]);
  assert.ok(sub?.job_id, 'the submission has a job');
  return one('SELECT id, address, lat, lng FROM field_jobs WHERE id=?', [sub.job_id]);
};

const TOTALS = (area, pitch = 3) => ({ area_sqft: area, by_pitch: [{ pitch, area_sqft: area }] });
async function passGate(t) {
  // Four verified measures at other addresses: the accuracy gate passes, so the submit looks the pin up.
  for (let i = 0; i < 4; i += 1) {
    const job = await field.createJobTx(t.scope, { customer_name: 'Gate Owner', address: `${100 + i} Gate Road, Richmond, KY 40475` });
    await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [38 + i / 100, -85, job.id]);
    await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy) VALUES (?,?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.pid, job.id, 'draw', 'final', '[]', '[]', JSON.stringify(TOTALS(2000)), 'verified']);
  }
}

test('a pin looked up at submit is stored on the lead job, not only in the no-area auto-measure branch', async () => {
  const t = await tenant('pin@estaerial.test');
  await passGate(t);
  const { est } = await typedLink(t);
  const body = lead({ footprint: '2000' });
  const res = await E.submitEstimate(est, body, { geocoder: async () => PIN });
  assert.equal(res.received, true);
  const job = await jobOf(t, body.request_key);
  assert.equal(Number(job.lat), PIN.lat, 'the job carries the looked-up latitude');
  assert.equal(Number(job.lng), PIN.lng, 'the job carries the looked-up longitude');
});

test('aerial.jpg: a job with no pin is geocoded on demand, the pin is persisted, and the shared imagery source answers', async () => {
  const t = await tenant('aerial@estaerial.test');
  const { l, est } = await typedLink(t);
  const body = lead({ footprint: '2000' });
  await E.submitEstimate(est, body, { geocode: false }); // no lookup at submit: the job is created with no coordinates
  const before = await jobOf(t, body.request_key);
  assert.equal(before.lat, null, 'precondition: the job has no pin');

  const seen = [];
  const realDepsFetch = E.estimatorDeps.fetch;
  const realFetch = globalThis.fetch;
  E.estimatorDeps.fetch = async (url) => { seen.push(String(url)); return { ok: true, arrayBuffer: async () => JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.byteLength) }; };
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('nominatim.openstreetmap.org')) return { ok: true, json: async () => [{ lat: String(PIN.lat), lon: String(PIN.lng), place_rank: 30, class: 'building', type: 'house' }] };
    return realFetch(url, opts);
  };
  const hadKey = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  process.env.GEOCODE_ENABLED = '1';
  try {
    const page = await anon().get(`/estimate/${l.token}/aerial.jpg?request_key=${body.request_key}`);
    assert.equal(page.statusCode, 200, 'the aerial route answers the photo, not 404');
    assert.match(String(page.headers['content-type']), /image\/jpeg/);

    const job = await jobOf(t, body.request_key);
    assert.equal(Number(job.lat), PIN.lat, 'the geocoded pin is persisted on the job');
    assert.equal(Number(job.lng), PIN.lng, 'the geocoded pin is persisted on the job');

    assert.equal(seen.length, 1, 'one imagery fetch');
    assert.match(seen[0], /kyraster\.ky\.gov\/arcgis\/rest\/services\/ImageServices\/Ky_KYAPED_Phase3_3IN_WGS84WM\/ImageServer\/exportImage/, 'the URL is built from the shared imagery source table');
    assert.match(seen[0], /size=640,640/, 'the still keeps the estimator framing');
    assert.match(seen[0], /compressionQuality=90/, 'the KyFromAbove sharpen/quality rule rides along, like the measure tool');
    assert.match(seen[0], /renderingRule=/, 'the KyFromAbove sharpen/quality rule rides along, like the measure tool');

    const buf = await E.aerialJpeg(est, body.request_key);
    assert.ok(Buffer.isBuffer(buf) && buf[0] === 0xff && buf[1] === 0xd8, 'aerialJpeg returns JPEG bytes');
  } finally {
    E.estimatorDeps.fetch = realDepsFetch;
    globalThis.fetch = realFetch;
    if (hadKey !== undefined) process.env.GOOGLE_MAPS_API_KEY = hadKey;
    delete process.env.GEOCODE_ENABLED;
  }
});

test('aerial.jpg v2: an approximate-only geocode hit still serves the photo and is NOT persisted on the job', async () => {
  const t = await tenant('approx@estaerial.test');
  const { est } = await typedLink(t);
  // A distinct address: geocodeAddress caches per address in-process, and the strict test above cached ADDRESS.
  const body = lead({ footprint: '2000', address: '8820 Approximated Avenue, Lexington, KY 40509' });
  await E.submitEstimate(est, body, { geocode: false });
  const before = await jobOf(t, body.request_key);
  assert.equal(before.lat, null, 'precondition: the job has no pin');

  const realDepsFetch = E.estimatorDeps.fetch;
  const realFetch = globalThis.fetch;
  E.estimatorDeps.fetch = async () => jpegResponse();
  globalThis.fetch = async (url, opts) => {
    // Nominatim answers with a street-level hit only: place_rank 26, a road — precision 'approximate'.
    if (String(url).includes('nominatim.openstreetmap.org')) return { ok: true, json: async () => [{ lat: String(PIN.lat), lon: String(PIN.lng), place_rank: 26, class: 'highway', type: 'residential' }] };
    return realFetch(url, opts);
  };
  const hadKey = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  process.env.GEOCODE_ENABLED = '1';
  const cap = captureErrors();
  try {
    const buf = await E.aerialJpeg(est, body.request_key);
    assert.ok(Buffer.isBuffer(buf) && buf[0] === 0xff && buf[1] === 0xd8, 'the photo path relaxes: an approximate pin still centers a photo');
    const job = await jobOf(t, body.request_key);
    assert.equal(job.lat, null, 'the approximate pin is NOT persisted on the job');
    assert.equal(job.lng, null, 'the approximate pin is NOT persisted on the job');
    assert.ok(cap.lines.some((l) => l.includes('[estimator-aerial]') && l.includes('pin_approximate_only')), 'the fallback is logged with its reason');
  } finally {
    cap.restore();
    E.estimatorDeps.fetch = realDepsFetch;
    globalThis.fetch = realFetch;
    if (hadKey !== undefined) process.env.GOOGLE_MAPS_API_KEY = hadKey;
    delete process.env.GEOCODE_ENABLED;
  }
});

test('aerial v3: the extensionless /aerial path serves the photo to an anonymous visitor (production LiteSpeed strips the query string on the .jpg path)', async () => {
  const t = await tenant('extless@estaerial.test');
  const { l, est } = await typedLink(t);
  const body = lead({ footprint: '2000' });
  await E.submitEstimate(est, body, { geocode: false });
  const job = await jobOf(t, body.request_key);
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [PIN.lat, PIN.lng, job.id]); // a stored strict pin: no geocode involved

  const realDepsFetch = E.estimatorDeps.fetch;
  E.estimatorDeps.fetch = async () => jpegResponse();
  try {
    const page = await anon().get(`/estimate/${l.token}/aerial?request_key=${body.request_key}`);
    assert.equal(page.statusCode, 200, 'the extensionless aerial route answers the photo, not 404');
    assert.match(String(page.headers['content-type']), /image\/jpeg/);
  } finally {
    E.estimatorDeps.fetch = realDepsFetch;
  }
});

test('aerial.jpg v2: an upstream non-OK answer returns null and logs upstream_status_<code>', async () => {
  const t = await tenant('upstream@estaerial.test');
  const { est } = await typedLink(t);
  const body = lead({ footprint: '2000' });
  await E.submitEstimate(est, body, { geocode: false });
  const job = await jobOf(t, body.request_key);
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [PIN.lat, PIN.lng, job.id]); // a stored strict pin: no geocode involved

  const realDepsFetch = E.estimatorDeps.fetch;
  E.estimatorDeps.fetch = async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) });
  const cap = captureErrors();
  try {
    const buf = await E.aerialJpeg(est, body.request_key);
    assert.equal(buf, null, 'a failed upstream answer still 404s (null), it does not throw or fake a photo');
    assert.ok(cap.lines.some((l) => l.includes('[estimator-aerial]') && l.includes(`job ${job.id}:`) && l.includes('upstream_status_503')), 'the bail is logged with job id and reason, no address');
    assert.ok(!cap.lines.some((l) => l.includes(body.address)), 'the log never carries the address');
  } finally {
    cap.restore();
    E.estimatorDeps.fetch = realDepsFetch;
  }
});
