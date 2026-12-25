// Estimate mode: a drop uses the area's stored quantity only when Apply is pressed. Empty stays empty.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-emode-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { buildClaimPacket } from '../src/field/claim-packet.js';
import { pageText } from '../src/field/plan-raster.js';
import { zipEntries } from '../src/util/zip.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const estimateIdFrom = (res) => Number((String(res.headers?.location || '').match(/[?&]id=(\d+)/) || [])[1]);
const lines = (id) => q('SELECT id, area_id, data FROM field_estimate_items WHERE estimate_id=? ORDER BY id', [id]);

async function setup(t) {
  const f = await seedRoofr(t);
  const started = await t.b.post(`/field/estimates?project=${t.projectId}`, { action: 'create', job_id: f.job.id, name: 'Claim', kind: 'structure' });
  const id = estimateIdFrom(started);
  const room = await t.must('estimate', { action: 'area-save', id, revision: 1, area: JSON.stringify({ kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 12, height_ft: 8 } }) });
  const rev = async () => (await q('SELECT revision FROM field_estimates WHERE id=?', [id]))[0].revision;
  const bath = await t.must('estimate', { action: 'area-save', id, revision: await rev(), area: JSON.stringify({ kind: 'room', name: 'Bath', geometry: { length_ft: 6, width_ft: 8, height_ft: 8, blocks: [{ h_ft: 1, from_floor_ft: 0 }] } }) });
  return { id, rev, kitchen: room.area, bath: bath.area };
}

const savedRoomShape = (id, area, offset = 0) => ({
  id, type:'area', vertices_pt:[[offset,0],[offset+10,0],[offset+10,12],[offset,12]],
  appearance:{closed:true, attrs:{kind:'room', area_id:area.id,name:area.name,ceiling_ft:8}},
});
const savedRoomPlan = (t, est, room, id, planId) => est.rev().then(revision => t.must('estimate', {
  id:est.id,action:'sketch-save',kind:'floor',revision, ...(planId ? {plan_id:planId} : {}),
  data:JSON.stringify({ units:'ftin',markups:[savedRoomShape(id,room)] }),
}));

test('field_estimate_mode_apply and wall height refuse without confirm', () => {
  assert.ok(toRestCall('field_estimate_mode_apply', { id: 1, revision: 1, catalog_id: 2, area_id: 3, surface: 'WallsSubs' }).local?.isError);
  assert.ok(toRestCall('field_estimate_item_wall_height', { id: 1, revision: 1, item_id: 4 }).local?.isError);
  const call = toRestCall('field_estimate_mode_apply', { confirm: true, id: 1, revision: 2, catalog_id: 4, area_id: 5, surface: 'Floor', quantity: '' });
  assert.equal(call.body.action, 'estimate-mode-apply');
  assert.equal(call.body.params.quantity, 'blank');
  assert.equal(call.body.params.surface, 'Floor');
});

test('apply copies the stored wall quantity only after confirm, a typed quantity wins, and an empty price stays empty', async () => {
  const t = await H.tenant('emode-apply@example.com');
  const item = await t.must('catalog', { action: 'create', name: 'Paint', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '4.00', category: 'Interior / Walls' });
  assert.equal(item.unit_materials_cents, null);
  const est = await setup(t);
  const walls = est.kitchen.quantities.WallsSubs;
  const gross = est.kitchen.quantities.Walls;
  assert.ok(walls > 0);
  assert.equal(typeof gross, 'number');
  const before = await lines(est.id);
  const savedKitchen = await savedRoomPlan(t, est, est.kitchen, 'kitchen');
  const previewQuery = `&id=${est.id}&tab=sketch&kind=floor&plan=${savedKitchen.sketch.id}&estimate_mode=1&em_catalog=${item.id}&apply_target=${est.kitchen.id}:WallsSubs:`;
  const preview = await t.read('estimate', previewQuery);
  assert.equal(preview.extra.apply_items.target.quantity, walls);
  assert.equal((await lines(est.id)).length, before.length, 'opening the drop does not add a line');
  const html = await t.html(`/field/estimate?project=${t.projectId}${previewQuery}`);
  assert.ok(html.includes('id="estimate-mode"'));
  assert.ok(html.includes('Apply catalog items'));
  assert.ok(html.includes('name="quantity"'));
  assert.ok(html.includes('Later drawing changes do not update it'));
  assert.doesNotMatch(html.slice(html.indexOf('id="estimate-mode"'), html.indexOf('id="sk-data"')), /Cotality|Symbility|Xactimate/);

  const applied = await t.must('estimate', { action: 'estimate-mode-apply', id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.kitchen.id, surface: 'WallsSubs' });
  const line = applied.items[0];
  assert.equal(line.quantity, walls);
  assert.equal(line.unit_materials_cents, null);
  assert.equal(line.area_id, est.kitchen.id);
  const stored = dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]);
  assert.equal(stored.quantity_source, 'typed');
  assert.equal(stored.quantity, walls);
  assert.equal(stored.unit_materials_cents, null);
  assert.equal(stored.orig_unit_materials_cents, null);
  const afterHtml = await t.html(`/field/estimate?project=${t.projectId}&id=${est.id}&tab=sketch&estimate_mode=1&kind=floor`);
  assert.ok(afterHtml.includes('Set wall height'));
  assert.ok(afterHtml.includes('Walls selector'));
  assert.ok(afterHtml.includes('>Title<'));
  assert.ok(afterHtml.includes('>Text<'));

  const typed = await t.must('estimate', { action: 'estimate-mode-apply', id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.kitchen.id, surface: 'WallsSubs', quantity: '3' });
  assert.equal(typed.items[0].quantity, 3);
  await t.must('estimate', { action: 'area-save', id: est.id, revision: await est.rev(), area: JSON.stringify({ id: est.kitchen.id, kind: 'room', name: 'Kitchen', geometry: { length_ft: 20, width_ft: 20, height_ft: 8 } }) });
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [typed.items[0].id]))[0]).quantity, 3, 'a later room change does not refill the quantity');

  const blank = await t.must('estimate', { action: 'estimate-mode-apply', id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.bath.id, surface: 'block', block_index: 0 });
  assert.equal(blank.items[0].quantity, null);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [blank.items[0].id]))[0]).quantity, null);

  const both = await t.must('estimate', { action: 'estimate-mode-apply', id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.kitchen.id, area_ids: [est.bath.id], surface: 'Floor' });
  assert.equal(both.items.length, 2);
  const qtyOf = async (areaId) => {
    const raw = (await q('SELECT quantities FROM field_estimate_areas WHERE id=?', [areaId]))[0].quantities;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const kq = await qtyOf(est.kitchen.id);
  const bq = await qtyOf(est.bath.id);
  assert.equal(both.items.find((l) => l.area_id === est.kitchen.id).quantity, kq.Floor);
  assert.equal(both.items.find((l) => l.area_id === est.bath.id).quantity, bq.Floor);
  assert.notEqual(kq.Floor, bq.Floor);

  const height = await t.must('estimate', { action: 'estimate-mode-wall-height', id: est.id, revision: await est.rev(), item_id: line.id, wall_height_ft: '4.5', note: 'partial height' });
  assert.equal(height.wall_height_ft, 4.5);
  assert.equal(height.note, 'partial height');
  assert.equal(height.quantity, walls);
  const cleared = await t.must('estimate', { action: 'estimate-mode-wall-height', id: est.id, revision: await est.rev(), item_id: line.id, wall_height_ft: '' });
  assert.equal(cleared.wall_height_ft, null);
  assert.equal(cleared.note, 'partial height');
  assert.equal(cleared.quantity, walls);

  const switched = await t.must('estimate', { action: 'estimate-mode-edit', id: est.id, revision: await est.rev(), op: 'walls', item_id: line.id, surface: 'Walls' });
  const gq = await qtyOf(est.kitchen.id);
  assert.equal(switched.quantity, gq.Walls);
  const flagged = await t.must('estimate', { action: 'estimate-mode-edit', id: est.id, revision: await est.rev(), op: 'subtractions', item_id: line.id, include_subtractions: '0' });
  assert.equal(flagged.quantity, gq.Walls);
  assert.equal(flagged.include_subtractions, false);
  const titled = await t.must('estimate', { action: 'estimate-mode-edit', id: est.id, revision: await est.rev(), op: 'title', text: 'Living areas' });
  assert.equal(titled.items[0].kind, 'title');
  assert.equal(titled.items[0].description, 'Living areas');

  // op=photo: doc_id is coerced to one id before the query; an array or object is refused with a 400, never a SQL error.
  const ownerKey = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'owner-write', scopes: ['read', 'write'] })).raw;
  const photoCall = async (doc_id) => app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${ownerKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'estimate-mode-edit', params: { id: est.id, revision: await est.rev(), item_id: line.id, op: 'photo', doc_id } } });
  for (const bad of [[1, 2], { id: 1 }, 'abc']) {
    const r = await photoCall(bad);
    assert.equal(r.statusCode, 400, `${JSON.stringify(bad)}: ${r.body.slice(0, 300)}`);
    assert.doesNotMatch(r.body, /SQL|syntax|workspace_id/i);
    assert.match(r.body, /Photo is invalid|needs a photo from this job/);
  }
  const webBad = await t.act('estimate', { action: 'estimate-mode-edit', id: est.id, revision: await est.rev(), item_id: line.id, op: 'photo', doc_id: { id: 1 } });
  assert.equal(webBad.statusCode, 400, webBad.body.slice(0, 300));
  assert.doesNotMatch(webBad.body, /SQL|syntax/i);
  const jobId = Number((await q('SELECT job_id FROM field_estimates WHERE id=?', [est.id]))[0].job_id);
  const doc = { id: Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'image/jpeg',10,?,?,'team')", [t.workspaceId, t.projectId, jobId, 'kitchen.jpg', 'e'.repeat(64), `fixture/${t.projectId}/kitchen.jpg`])).insertId) };
  const pictured = await t.must('estimate', { action: 'estimate-mode-edit', id: est.id, revision: await est.rev(), item_id: line.id, op: 'photo', doc_id: String(doc.id) });
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]).doc_id, Number(doc.id), JSON.stringify(pictured).slice(0, 200));

  const viewer = await H.withRole(t, 'emode-viewer@example.com', ['jobs.view'], 'Val Viewer');
  const denied = await viewer.b.post(`/field/estimate?format=json&project=${t.projectId}`, { action: 'estimate-mode-apply', id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.kitchen.id, surface: 'Floor' });
  assert.equal(denied.statusCode, 403, denied.body.slice(0, 240));
  const readKey = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read', scopes: ['read'] })).raw;
  const low = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${readKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'estimate-mode-apply', params: { id: est.id, revision: await est.rev(), catalog_id: item.id, area_id: est.kitchen.id, surface: 'Floor' } } });
  assert.equal(low.statusCode, 403, low.body.slice(0, 240));
  const viewerKey = (await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer-write', scopes: ['read', 'write'] })).raw;
  const viewerWrite = await app.inject({ method: 'POST', url: '/api/v1/tools/field/estimate', headers: { authorization: `Bearer ${viewerKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'estimate-mode-wall-height', params: { id: est.id, revision: await est.rev(), item_id: line.id, wall_height_ft: '9' } } });
  assert.equal(viewerWrite.statusCode, 403, viewerWrite.body.slice(0, 200));

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', `other-em-${Date.now()}.example`]);
  const other = { ...H.client(t.userId, t.workspaceId, p2.insertId), workspaceId: t.workspaceId, userId: t.userId, projectId: p2.insertId };
  assert.equal((await other.act('estimate', { action: 'estimate-mode-apply', id: est.id, revision: 1, catalog_id: item.id, area_id: est.kitchen.id, surface: 'Floor' })).statusCode, 404);
  const stranger = await H.tenant('emode-stranger@example.com');
  assert.equal((await stranger.act('estimate', { action: 'estimate-mode-apply', id: est.id, revision: 1, catalog_id: item.id, area_id: est.kitchen.id, surface: 'Floor' })).statusCode, 404);
  assert.equal(dataOf((await q('SELECT data FROM field_estimate_items WHERE id=?', [line.id]))[0]).quantity, gq.Walls);
});


test('plan-scoped mode rejects cross-plan targets/stale revisions and commits only the first identical review', async () => {
  const t = await H.tenant('emode-plan@example.com');
  const item = await t.must('catalog', { action:'create', name:'Synthetic tile',type:'material',measure_key:'each',
    coverage:'1',unit:'each',estimate_unit:'SF',cost:'4.00',category:'Interior / Floor' });
  const est = await setup(t);
  const a = (await savedRoomPlan(t, est, est.kitchen, 'kitchen')).sketch;
  const add = await t.must('estimate',{id:est.id,action:'plan-add',revision:await est.rev(),kind:'floor',name:'Second floor'});
  const planId = Number(add.plan_id || add.plan?.id || add.sketch?.id);
  assert.ok(planId > 0);
  const b = (await savedRoomPlan(t, est, est.bath, 'bath', planId)).sketch;
  assert.notEqual(a.id,b.id);
  const base = { action:'estimate-mode-apply', id:est.id, revision:await est.rev(),catalog_id:item.id,
    area_id:est.kitchen.id,surface:'Floor',apply_plan_id:a.id,apply_plan_kind:'floor',apply_plan_revision:a.revision,
    apply_shape_id:'kitchen',apply_quantity_mode:'saved' };
  const cross = await t.act('estimate',{...base,area_id:est.bath.id,apply_shape_id:'bath'});
  assert.equal(cross.statusCode,400);
  const stalePlan = await t.act('estimate',{...base,apply_plan_revision:a.revision+1});
  assert.equal(stalePlan.statusCode,409);
  const missingBlock = await t.act('estimate',{...base,surface:'block',block_index:''});
  assert.equal(missingBlock.statusCode,400);
  assert.equal((await lines(est.id)).length,0);
  const responses = await Promise.all([t.act('estimate',base), t.act('estimate',base)]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,409]);
  const stored = await lines(est.id);
  assert.equal(stored.length,1);
  assert.equal(Number(stored[0].area_id),Number(est.kitchen.id));
  assert.equal(dataOf(stored[0]).quantity,120);
  const appliedRevision = base.revision + 1;
  assert.equal(await est.rev(), appliedRevision);

  // The reopen and all downloaded formats must reflect the same approved
  // snapshot, not a fresh drawing measurement or a new Apply.
  const reopened = await t.read('estimate', `&id=${est.id}`);
  const reopenedLine = reopened.extra.items.find(x => Number(x.id) === Number(stored[0].id));
  assert.equal(reopenedLine.description, 'Synthetic tile');
  assert.equal(reopenedLine.quantity, 120);
  assert.equal(reopenedLine.unit, 'SF');
  const download = ext => t.b.get(`/field/estimate/${est.id}.${ext}?project=${t.projectId}`);
  const pdf = await download('pdf');
  assert.equal(pdf.statusCode, 200);
  const sheetText = (await pageText(pdf.rawPayload, 0)).text;
  assert.match(sheetText, /Synthetic tile 120 SF/);

  const xlsx = await download('xlsx');
  assert.equal(xlsx.statusCode, 200);
  const sheet = zipEntries(xlsx.rawPayload).find(entry => entry.name === 'xl/worksheets/sheet1.xml').data.toString('utf8');
  const itemRow = sheet.match(/<row r="2">[\s\S]*?<\/row>/)?.[0];
  assert.match(itemRow, /Synthetic tile/);
  assert.match(itemRow, /<c r="D2"><v>120<\/v><\/c>/);
  assert.match(itemRow, /<c r="E2"[^>]*>[^]*?<t[^>]*>SF<\/t>/);
  const xml = await download('xml');
  assert.equal(xml.statusCode, 200);
  assert.match(xml.body, /<ItemDescription>Synthetic tile<\/ItemDescription>[\s\S]*?<Quantity>120<\/Quantity>/);
  const row = { id: est.id, job_id: Number(reopened.extra.estimate.job_id), revision: appliedRevision };
  const selections = { photoIds: [], documentIds: [], uploads: [] };
  const packet = await buildClaimPacket(t.scope, row, selections, true);
  assert.match((await pageText(packet, 0)).text, new RegExp(`Revision ${appliedRevision}\\b`));
  assert.match((await pageText(packet, 1)).text, /Synthetic tile 120 SF/);
  await assert.rejects(buildClaimPacket(t.scope, { ...row, revision: appliedRevision - 1 }, selections, true), e => e.statusCode === 409);
  assert.equal(await est.rev(), appliedRevision, 'reading or exporting does not change the approved revision');
});
