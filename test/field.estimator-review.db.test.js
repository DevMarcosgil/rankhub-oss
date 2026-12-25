// Real SQL and HTTP regressions for the November estimator review. Synthetic leads only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { dbAvailable, resetTables } from './helpers.js';
process.env.GEOCODE_ENABLED = '0';
process.env.ESTIMATOR_GHL = '0';
process.env.ESTIMATOR_AUTO_MEASURE = '0';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');
const field = await import('../src/field/store.js');
const { consumeRateLimit } = await import('../src/security.js');
let app;
before(async () => { assert.ok(ok, 'private database required'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);
function pdfStreams(body) {
  const buf = Buffer.from(body);
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const start = buf.indexOf('stream', i);
    if (start < 0) break;
    let data = start + 'stream'.length;
    if (buf[data] === 0x0d) data += 1;
    if (buf[data] === 0x0a) data += 1;
    const end = buf.indexOf('endstream', data);
    if (end < 0) break;
    let sliceEnd = end;
    if (buf[sliceEnd - 1] === 0x0a) sliceEnd -= 1;
    if (buf[sliceEnd - 1] === 0x0d) sliceEnd -= 1;
    try { out.push(zlib.inflateSync(buf.subarray(data, sliceEnd)).toString('latin1')); } catch { /* a stream that is not deflated */ }
    i = end + 'endstream'.length;
  }
  return out.join('\n').replace(/<([0-9A-Fa-f]+)>/g, (_, hex) => Buffer.from(hex, 'hex').toString('latin1'));
}
async function fixture() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'review@example.test', password: 'longenough123', workspaceName: 'Synthetic Roofing' });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Review', 'review.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  await E.saveMaterials(scope, { m0_name: 'Roof A', m0_active: '1', m0_medium_low: '300', m0_medium_high: '400', m0_low_low: '200', m0_low_high: '300', m0_story: '100', m1_name: 'Roof B', m1_active: '1', m1_medium_low: '400', m1_medium_high: '500' });
  const link = await E.createEstimator(scope, { name: 'Review' });
  const est = await E.estimatorByToken(link.token);
  const request_key = crypto.randomUUID();
  await E.submitEstimate(est, { request_key, name: 'Synthetic Homeowner', email: 'synthetic@example.test', phone: '555-0100', address: '1427 Maple Lane, Richmond, KY 40475', stories: '2', pitch_band: 'medium', material: 'shingle' });
  const sub = await one('SELECT * FROM field_estimator_submissions WHERE request_key=?', [request_key]);
  for (let i = 0; i < 4; i++) {
    const job = await field.createJobTx(scope, { customer_name: 'Gate fixture', address: `${i} Test Road` });
    await q("INSERT INTO field_measures (workspace_id,project_id,job_id,source,status,facets,edges,totals,accuracy) VALUES (?,?,?,'draw','final','[]','[]',?,'verified')", [workspaceId, p.insertId, job.id, JSON.stringify({ area_sqft: 1000 })]);
  }
  return { scope, est, link, request_key, sub };
}
async function measured(f, area = 2000) {
  await q("INSERT INTO field_measures (workspace_id,project_id,job_id,source,status,facets,edges,totals) VALUES (?,?,?,'draw','draft','[]','[]',?)", [f.scope.workspaceId, f.scope.projectId, f.sub.job_id, JSON.stringify({ area_sqft: area, by_pitch: [{ pitch: 6, area_sqft: area }] })]);
}
test('delayed review uses the saved two-story surcharge', async () => {
  const f = await fixture(); await measured(f);
  const r = await E.reviewEstimate(f.est, f.request_key);
  assert.deepEqual(r.price, { low_cents: 800000, high_cents: 1000000 });
  assert.equal(r.results.cards[0].low_cents, 800000);
  assert.equal(r.results.cards[0].high_cents, 1000000);
});
test('manual area and slope replace current cards and persisted quote; failed edits preserve it', async () => {
  const f = await fixture(); await measured(f); await E.reviewEstimate(f.est, f.request_key);
  const r = await E.manualEstimate(f.est, { request_key: f.request_key, footprint: '1000', pitch_band: 'low' });
  const row = await one('SELECT * FROM field_estimator_submissions WHERE id=?', [f.sub.id]);
  assert.equal(row.pitch_band, 'low');
  assert.equal(r.price.low_cents, Math.round(r.measured.sqft / 100 * 30000));
  assert.equal(r.results.cards[0].low_cents, r.price.low_cents);
  assert.equal(Number(row.roof_sqft), r.measured.sqft);
  assert.deepEqual((await E.reviewEstimate(f.est, f.request_key)).price, r.price);
  const pdf = await app.inject({ url: `/estimate/${f.link.token}/pdf?request_key=${f.request_key}` });
  assert.equal(pdf.statusCode, 200);
  const text = pdfStreams(pdf.rawPayload);
  assert.ok(text.includes(`Roof area from the measure: ${r.measured.sqft} sq ft`));
  assert.ok(text.includes(`Range ${field.money(r.price.low_cents)} to ${field.money(r.price.high_cents)}`));
  const count = await one('SELECT COUNT(*) n FROM field_measures WHERE job_id=?', [f.sub.job_id]);
  await assert.rejects(E.manualEstimate(f.est, { request_key: f.request_key, rings: [[[0, 0]]], pitch_band: 'medium' }));
  assert.deepEqual(await one('SELECT COUNT(*) n FROM field_measures WHERE job_id=?', [f.sub.job_id]), count);
  assert.deepEqual(await one('SELECT * FROM field_estimator_submissions WHERE id=?', [f.sub.id]), row);
});
test('traced planes keep their own pitch per facet; a plain ring takes the band pitch', async () => {
  const f = await fixture();
  const DLAT = 30.48 / 110999, DLNG = 30.48 / 87730, LA = 38.0406, LO = -84.5037;
  const sq = (lo, la) => [[lo, la], [lo + DLNG, la], [lo + DLNG, la + DLAT], [lo, la + DLAT]];
  const rings = [{ ring: sq(LO, LA), pitch: 4 }, { ring: sq(LO + 0.001, LA), pitch: 10 }, sq(LO + 0.002, LA)];
  const r = await E.manualEstimate(f.est, { request_key: f.request_key, rings: JSON.stringify(rings), pitch_band: 'medium' });
  const m = await one('SELECT * FROM field_measures WHERE job_id=? ORDER BY id DESC', [f.sub.job_id]);
  const facets = typeof m.facets === 'string' ? JSON.parse(m.facets) : m.facets;
  assert.deepEqual(facets.map((x) => x.pitch), [4, 10, 6]);
  assert.ok(facets.every((x) => x.pitch_source === 'drawn'));
  assert.ok(r.measured.sqft > 30000 && r.measured.sqft < 40000, `pitched total should be ~34.7k sq ft, got ${r.measured.sqft}`);
});
test('asking for a person creates one measure task and sticks; a repeat tap does not duplicate it', async () => {
  const f = await fixture();
  assert.deepEqual(await E.requestHumanMeasure(f.est, { request_key: f.request_key }), { requested: true });
  assert.deepEqual(await E.requestHumanMeasure(f.est, { request_key: f.request_key }), { requested: true, again: true });
  const tasks = await one("SELECT COUNT(*) n FROM crm_tasks WHERE contact_id=? AND title LIKE 'Measure this roof:%'", [f.sub.contact_id]);
  assert.equal(Number(tasks.n), 1);
  const r = await E.reviewEstimate(f.est, f.request_key);
  assert.equal(r.human_requested, true);
  assert.equal(r.docs_ready, true);
});
test('documents stay locked until the contact on file has both an email and a phone', async () => {
  const f = await fixture();
  assert.equal((await E.reviewEstimate(f.est, f.request_key)).docs_ready, true);
  await q("UPDATE crm_contacts SET phone='' WHERE id=?", [f.sub.contact_id]);
  assert.equal((await E.reviewEstimate(f.est, f.request_key)).docs_ready, false);
  await q("UPDATE crm_contacts SET phone='555-0100', email='' WHERE id=?", [f.sub.contact_id]);
  assert.equal((await E.reviewEstimate(f.est, f.request_key)).docs_ready, false);
});
test('the parity tracer save converts photo pixels to a measured roof with edges', async () => {
  const f = await fixture();
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [38.0406, -84.5037, f.sub.job_id]);
  const r = await E.traceSave(f.est, {
    request_key: f.request_key, p1: [0, 320], p2: [640, 320], ref_len: '413.47', ref_unit: 'ft', rotation: 0,
    facets: [
      { id: 'fa', ring_px: [[220, 220], [420, 220], [420, 420], [220, 420]], pitch: 6, structure: 'House' },
      { id: 'fb', ring_px: [[420, 220], [620, 220], [620, 420], [420, 420]], pitch: 6, structure: 'House' },
    ],
    edges: [],
  });
  // 200 px is 50 Mercator metres; on the ground at this latitude a side is 50 x cos(38 deg) = 129 ft,
  // so two 129x129 ft planes at 6/12 pitch come to ~37,300 sq ft of roof.
  assert.ok(r.measured.sqft > 36500 && r.measured.sqft < 38000, `expected ~37,300 sq ft, got ${r.measured.sqft}`);
  const m = await one('SELECT * FROM field_measures WHERE job_id=? ORDER BY id DESC', [f.sub.job_id]);
  const facets = typeof m.facets === 'string' ? JSON.parse(m.facets) : m.facets;
  assert.equal(facets.length, 2);
  assert.equal(facets[0].structure, 'House');
  const totals = typeof m.totals === 'string' ? JSON.parse(m.totals) : m.totals;
  assert.ok(totals.ridge_ft > 120 && totals.ridge_ft < 138, `the shared side should be a ~129 ft ridge, got ${totals.ridge_ft}`);
  assert.equal(r.trace.measure_id, Number(m.id));
});
const footprints = await import('../src/field/footprints.js');
test('the map editor save takes native lng/lat facets and reprices the estimate', async () => {
  const f = await fixture();
  const center = { lat: 38.0406, lng: -84.5037 };
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [center.lat, center.lng, f.sub.job_id]);
  const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => footprints.pointFromOverlay(x, y, center, 80));
  const r = await E.mapSave(f.est, {
    request_key: f.request_key,
    facets: [
      { id: 'ma', ring: ring(34.375, 34.375, 65.625, 65.625), pitch: 6, pitch_source: 'drawn', structure: 'House' },
      { id: 'mb', ring: ring(65.625, 34.375, 96.875, 65.625), pitch: 6, pitch_source: 'drawn', structure: 'House' },
    ],
    edges: [],
  });
  // The same two squares the tracer test draws in pixels: ~129 ft sides at 6/12, ~37,300 sq ft.
  assert.ok(r.review.measured.sqft > 36500 && r.review.measured.sqft < 38000, `expected ~37,300 sq ft, got ${r.review.measured.sqft}`);
  const totals = typeof r.totals === 'string' ? JSON.parse(r.totals) : r.totals;
  assert.ok(totals.ridge_ft > 120 && totals.ridge_ft < 138, `the shared side should be a ~129 ft ridge, got ${totals.ridge_ft}`);
  // The saved measure is the one the editor adopts when the page reopens.
  const cur = await E.mapCurrent(f.est, f.request_key);
  assert.equal(cur.measure.id, r.id);
  assert.equal(cur.measure.facets.length, 2);
  assert.equal(cur.pitch.state, null);
});
test('the map draft autosaves, comes back on reload, and a save clears it', async () => {
  const f = await fixture();
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [38.0406, -84.5037, f.sub.job_id]);
  assert.equal(await E.mapDraftFor(f.est, f.request_key), null);
  const saved = await E.mapDraftSave(f.est, { request_key: f.request_key, facets: [{ id: 'd1', ring: [[-84.504, 38.041], [-84.503, 38.041], [-84.503, 38.04], [-84.504, 38.04]], pitch: 6, pitch_source: 'drawn' }], edges: [], settings: { grid: true, grid_ft: 1, rotation: 0, lines: [] }, base_revision: 1 });
  assert.equal(saved.facets, 1);
  const draft = await E.mapDraftFor(f.est, f.request_key);
  assert.equal(draft.facets.length, 1);
  assert.equal(draft.stale, false);
  assert.equal(draft.settings.grid, true);
  await E.mapSave(f.est, { request_key: f.request_key, facets: draft.facets, edges: [] });
  assert.equal(await E.mapDraftFor(f.est, f.request_key), null);
});
test('concurrent choices create one follow-up and replays return the stored choice', async () => {
  const f = await fixture(); await measured(f); await E.reviewEstimate(f.est, f.request_key);
  const requests = await Promise.all(Array.from({ length: 6 }, (_, i) => E.chooseMaterial(f.est, { request_key: f.request_key, material: i % 2 ? 'Roof B' : 'Roof A' })));
  const row = await one('SELECT * FROM field_estimator_submissions WHERE id=?', [f.sub.id]);
  assert.equal(requests.filter(r => !r.again).length, 1);
  assert.ok(requests.every(r => r.material === row.chosen_material));
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_tasks WHERE contact_id=? AND title LIKE 'Send proposal:%'", [f.sub.contact_id])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_notes WHERE contact_id=? AND body LIKE 'The homeowner asked%'", [f.sub.contact_id])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM field_estimator_events WHERE step='proposal' AND estimator_id=?", [f.est.id])).n), 1);
  await assert.rejects(E.manualEstimate(f.est, { request_key: f.request_key, footprint: '900', pitch_band: 'low' }), { statusCode: 409 });
  await measured(f, 4000);
  const historical = await E.reviewEstimate(f.est, f.request_key);
  assert.equal(historical.measured.sqft, 2000);
  assert.equal(historical.price.low_cents, Number(row.shown_low_cents));
});
test('hourly link budget aggregates IPs and embed routes independently of per-IP protection', async () => {
  const f = await fixture();
  for (let i = 0; i < 58; i++) assert.equal(await consumeRateLimit(`estimate-link:${f.est.id}`, { limit: 60, seconds: 3600 }), true);
  const post = (ip, embed = '') => app.inject({ method: 'POST', url: `/estimate/${f.link.token}${embed}`, remoteAddress: ip, payload: { unexpected: true } });
  assert.equal((await post('192.0.2.1')).statusCode, 400);
  assert.equal((await post('192.0.2.2', '/embed')).statusCode, 400);
  const blocked = await post('192.0.2.2');
  assert.equal(blocked.statusCode, 429); assert.equal(blocked.headers['retry-after'], '3600');
  const other = await E.createEstimator(f.scope, { name: 'Other' });
  assert.equal((await app.inject({ method: 'POST', url: `/estimate/${other.token}`, remoteAddress: '192.0.2.1', payload: { unexpected: true } })).statusCode, 400);
});

test('a database failure rolls back both the new measure and quote, then retry succeeds', async () => {
  const f = await fixture(); await measured(f); await E.reviewEstimate(f.est, f.request_key);
  const old = await one('SELECT * FROM field_estimator_submissions WHERE id=?', [f.sub.id]);
  const count = await one('SELECT COUNT(*) n FROM field_measures WHERE job_id=?', [f.sub.job_id]);
  await q("CREATE TRIGGER estimator_review_fail BEFORE UPDATE ON field_estimator_submissions FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic save failure'");
  try {
    await assert.rejects(E.manualEstimate(f.est, { request_key: f.request_key, footprint: '900', pitch_band: 'low' }), /synthetic save failure/);
  } finally { await q('DROP TRIGGER estimator_review_fail'); }
  assert.deepEqual(await one('SELECT * FROM field_estimator_submissions WHERE id=?', [f.sub.id]), old);
  assert.deepEqual(await one('SELECT COUNT(*) n FROM field_measures WHERE job_id=?', [f.sub.job_id]), count);
  assert.ok((await E.manualEstimate(f.est, { request_key: f.request_key, footprint: '900', pitch_band: 'low' })).price.low_cents < Number(old.shown_low_cents));
});
test('concurrent manual edits and reviews leave a single consistent current quote', async () => {
  const f = await fixture(); await measured(f); await E.reviewEstimate(f.est, f.request_key);
  const results = await Promise.all([
    E.manualEstimate(f.est, { request_key: f.request_key, footprint: '900', pitch_band: 'low' }),
    E.reviewEstimate(f.est, f.request_key),
    E.manualEstimate(f.est, { request_key: f.request_key, footprint: '1800', pitch_band: 'low' }),
  ]);
  for (const r of [results[0], results[2]]) {
    assert.equal(r.price.low_cents, Math.round(r.measured.sqft / 100 * 30000));
    assert.equal(r.results.cards[0].low_cents, r.price.low_cents);
  }
  const r = await E.reviewEstimate(f.est, f.request_key);
  const newest = await one('SELECT totals FROM field_measures WHERE job_id=? ORDER BY id DESC LIMIT 1', [f.sub.job_id]);
  const totals = typeof newest.totals === 'string' ? JSON.parse(newest.totals) : newest.totals;
  assert.equal(r.measured.sqft, Math.round(totals.area_sqft));
  assert.equal(r.price.low_cents, Math.round(r.measured.sqft / 100 * 30000));
});
test('an edit to an unpriced slope clears the old quote and cards together', async () => {
  const f = await fixture(); await measured(f); await E.reviewEstimate(f.est, f.request_key);
  const r = await E.manualEstimate(f.est, { request_key: f.request_key, footprint: '900', pitch_band: 'steep' });
  assert.equal(r.price, null); assert.equal(r.results, null); assert.equal(r.locked_reason, 'no_price');
  assert.equal((await one('SELECT pitch_band FROM field_estimator_submissions WHERE id=?', [f.sub.id])).pitch_band, 'steep');
});
