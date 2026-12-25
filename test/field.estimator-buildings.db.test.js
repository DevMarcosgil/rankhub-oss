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
async function fixture(verified = true) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'review@example.test', password: 'longenough123', workspaceName: 'Synthetic Roofing' });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Review', 'review.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  await E.saveMaterials(scope, { m0_name: 'Roof A', m0_active: '1', m0_medium_low: '300', m0_medium_high: '400', m0_low_low: '200', m0_low_high: '300', m0_story: '100', m1_name: 'Roof B', m1_active: '1', m1_medium_low: '400', m1_medium_high: '500' });
  const link = await E.createEstimator(scope, { name: 'Review' });
  await E.saveFlow(scope, { id: link.id, typed_footprint: '1', financing_on: '1', financing_months: '12', financing_apr: '0' });
  const est = await E.estimatorByToken(link.token);
  if (verified) for (let i = 0; i < 4; i++) {
    const job = await field.createJobTx(scope, { customer_name: 'Gate fixture', address: `${i} Test Road` });
    await q("INSERT INTO field_measures (workspace_id,project_id,job_id,source,status,facets,edges,totals,accuracy) VALUES (?,?,?,'draw','final','[]','[]',?,'verified')", [workspaceId, p.insertId, job.id, JSON.stringify({ area_sqft: 1000 })]);
  }
  const input = {
    request_key: crypto.randomUUID(), name: 'Synthetic Homeowner', email: 'owner@example.test', phone: '555-0100', address: '1427 Maple Lane, Richmond, KY 40475',
    stories: '2', structure_name: ['House', 'Garage'], structure_pitch: ['medium', 'low'], structure_footprint: ['1000', '500']
  };
  const post = payload => app.inject({ method: 'POST', url: link.path, payload });
  const form = async payload => {
    const encoded = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) for (const value of [v].flat()) encoded.append(k, value);
    return app.inject({ method: 'POST', url: link.path + '/embed', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: encoded.toString() });
  };
  return { scope, est, link, input, post, form };
}

test('each pitch contributes its own area, price and story surcharge before one financing calculation', async () => {
  const { input, post, form, link, est } = await fixture();
  const response = await post(input);
  assert.equal(response.statusCode, 200, response.body);
  const r = response.json();
  // 1,118 sqft at $400–500 per square plus 527 sqft at $300–400.
  assert.deepEqual(r.price, { low: '$6,053.00', high: '$7,698.00' });
  assert.deepEqual(r.cards.map(c => c.name), ['Roof A']);
  assert.equal(r.cards[0].monthly_low, '$504.42');
  assert.equal(r.roof.sqft, 1645);
  assert.deepEqual(r.buildings.map(b => b.sqft), [1118, 527]);
  assert.deepEqual((await post(input)).json(), r);
  assert.equal((await post({ ...input, structure_pitch: ['low', 'low'] })).statusCode, 409);
  assert.equal((await one("SELECT COUNT(*) n FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND title LIKE 'Instant estimate:%'", [est.workspace_id, est.project_id])).n, 1);
  const html = await form(input);
  assert.equal(html.statusCode, 200, html.body.slice(0, 100));
  assert.match(html.body, /Garage/);
  assert.match(html.body, /12 months/);
  assert.doesNotMatch(html.body, /Acme Roofing|GAF Certified/);
  const pdf = await app.inject({ url: link.path + '/pdf?request_key=' + input.request_key });
  assert.equal(pdf.statusCode, 200);
  assert.match(pdfStreams(pdf.rawPayload), /Garage/);
  assert.doesNotMatch(pdfStreams(pdf.rawPayload), /Acme Roofing|010-0100/);
  const current = await E.reviewEstimate(est, input.request_key);
  assert.equal(current.price.low_cents, 605300);
});

test('missing rates, missing dimensions or locked accuracy never price just the first structure', async () => {
  const { post, input } = await fixture();
  for (const extra of [{ structure_pitch: ['medium', 'flat'] }, { structure_pitch: ['medium', ''] }, { structure_footprint: ['1000', ''] }]) {
    const response = await post({ ...input, request_key: crypto.randomUUID(), ...extra });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().price, null);
  }
  assert.equal((await post({ ...input, structure_footprint: ['1000', '21000'] })).statusCode, 400);
  assert.equal((await post({ ...input, structure_pitch: ['medium', 'bogus'] })).statusCode, 400);
  assert.equal((await post({ ...input, structure_name: Array(9).fill('House') })).statusCode, 400);
  await q("UPDATE field_measures SET accuracy='unverified'");
  assert.equal((await post(input)).json().price, null);
});

test('correcting dimensions preserves the lead, rejects stale proposal requests and locks the chosen scope', async () => {
  const { post, input, est } = await fixture();
  const first = (await post(input)).json();
  const edit = {
    revise_buildings: '1', request_key: input.request_key, building_version: first.building_version,
    structure_name: input.structure_name, structure_pitch: input.structure_pitch, structure_footprint: ['1000', '1000'], stories: '1'
  };
  const saved = await post(edit);
  assert.equal(saved.statusCode, 200, saved.body);
  const revised = saved.json();
  assert.equal(revised.roof.sqft, 2172);
  assert.equal((await post(edit)).statusCode, 409);
  const choice = { material_choice: 'Roof A', request_key: input.request_key };
  assert.equal((await post({ ...choice, building_version: first.building_version })).statusCode, 409);
  assert.equal((await post({ ...choice, building_version: revised.building_version })).statusCode, 200);
  assert.equal((await post({ ...edit, building_version: revised.building_version })).statusCode, 409);
  assert.equal((await one("SELECT COUNT(*) n FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND title LIKE 'Instant estimate:%'", [est.workspace_id, est.project_id])).n, 1);
  assert.equal((await E.reviewEstimate(est, input.request_key)).results.roof.sqft, 2172);
});

test('a traced measure supersedes the buildings totals; a typed footprint still cannot', async () => {
  const { est, input, post } = await fixture();
  const response = await post(input);
  assert.equal(response.statusCode, 200, response.body);
  assert.ok((await E.reviewEstimate(est, input.request_key)).results?.buildings?.length, 'fixture starts from a buildings estimate');
  await assert.rejects(E.manualEstimate(est, { request_key: input.request_key, footprint: '900', pitch_band: 'low' }), { statusCode: 409 });
  const DLAT = 30.48 / 110999, DLNG = 30.48 / 87730, LA = 38.0406, LO = -84.5037;
  const sq = (lo, la) => [[lo, la], [lo + DLNG, la], [lo + DLNG, la + DLAT], [lo, la + DLAT]];
  const rings = [{ ring: sq(LO, LA), pitch: 4 }, { ring: sq(LO + 0.001, LA), pitch: 10 }];
  const r = await E.manualEstimate(est, { request_key: input.request_key, rings: JSON.stringify(rings), pitch_band: 'medium' });
  assert.ok(r.measured.sqft > 20000 && r.measured.sqft < 26000, `traced total should be ~23.6k sq ft, got ${r.measured.sqft}`);
  const after = await E.reviewEstimate(est, input.request_key);
  assert.ok(!after.results?.buildings, 'buildings totals are gone after a trace');
  assert.equal(after.measured.sqft, r.measured.sqft);
});
