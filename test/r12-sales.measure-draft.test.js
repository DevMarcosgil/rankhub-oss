// test/r12-sales.measure-draft.test.js — r12 BQ-27 (2026-10-06): DIY draw tool polish. The page autosaves a draft a
// moment after every change (field_measure_drafts, migration 130), a reload restores it, Save deletes it; grid snap,
// rotate and "apply pitch to all facets" ride in the same draft. The headless part runs the real public/field-measure.js
// in Node against a small fake DOM, with MapLibre and Terra Draw replaced by stubs (a module resolve hook), and the real
// app behind fetch: change → autosave POST → reload (GET the page again) → the draft is drawn back. Synthetic data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r12-draft-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
const S = { id: 'd1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6, pitch_source: 'drawn' };
const N = { id: 'd1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6, pitch_source: 'drawn' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Draft Roof' });
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = `/field/measure?format=json&project=${p.insertId}`;
  return { workspaceId, userId, projectId: p.insertId, scope, job, b, url };
}
async function member(a, email, roleName) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  const r = (await team.listRoles(a.scope)).find(x => x.name === roleName);
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: r.id });
  await team.assign(a.scope, { job_id: a.job.id, user_id: u.insertId, role_label: 'crew' });
  return { userId: u.insertId, b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` }), scope: { ...a.scope, userId: u.insertId } };
}

test('BQ-27 store: a draft per measure and login; stale after a save; Save, typed totals and finalize delete it; final and manual refuse; refusals (fixtures that must fail)', async () => {
  const a = await tenant('draft1@example.com');
  const m = await M.createMeasure(a.scope, { job_id: a.job.id });
  const d = await M.saveDraft(a.scope, { id: m.id, base_revision: 1, facets: [S, N], edges: [], settings: { grid: true, grid_ft: 2, rotation: -30 } });
  assert.deepEqual([d.stale, d.facets, d.settings], [false, 2, { grid: true, grid_ft: 2, rotation: 330 }]);
  await M.saveDraft(a.scope, { id: m.id, base_revision: 1, facets: [S], edges: [] });
  assert.equal(Number((await one('SELECT saves FROM field_measure_drafts WHERE measure_id=?', [m.id])).saves), 2, 'one row, updated in place');
  const bow = { ...S, id: 'd1e2d3c4-0000-4000-8000-00000000000b', ring: [O, off(40, 30), off(40, 0), off(0, 30)] };
  assert.equal((await M.saveDraft(a.scope, { id: m.id, base_revision: 1, facets: [bow], edges: [] })).facets, 1, 'a half-drawn, self-crossing facet still autosaves');
  await assert.rejects(M.saveDraft(a.scope, { id: m.id, facets: [{ id: 'x', ring: [['a', 1]] }] }), { statusCode: 400 });
  await assert.rejects(M.saveDraft(a.scope, { id: m.id, facets: [S], edges: [{ id: 'e', type: 'gutter' }] }), { statusCode: 400 });
  await assert.rejects(M.saveDraft(a.scope, { id: m.id, facets: Array.from({ length: 61 }, (_, i) => ({ ...S, id: `f${i}` })) }), { statusCode: 400 });
  const other = await tenant('draft1b@example.com');
  await assert.rejects(M.saveDraft(other.scope, { id: m.id, facets: [S] }), { statusCode: 404 }, 'another tenant');
  const saved = await M.saveMeasure(a.scope, { id: m.id, revision: 1, facets: [S], edges: [] });
  assert.equal(await M.readDraft(a.scope, m.id), null, 'Save deletes the draft');
  await M.saveDraft(a.scope, { id: m.id, base_revision: 1, facets: [S, N], edges: [] });
  const stale = await M.readDraft(a.scope, m.id);
  assert.equal(stale.stale, true, 'drawn on revision 1, the measure is at 2');
  await M.finalizeMeasure(a.scope, { id: m.id, revision: saved.revision });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measure_drafts WHERE measure_id=?', [m.id])).n), 0, 'finalize deletes drafts');
  await assert.rejects(M.saveDraft(a.scope, { id: m.id, facets: [S] }), { statusCode: 409 });
  const typed = await M.createMeasure(a.scope, { job_id: a.job.id, source: 'manual' });
  await assert.rejects(M.saveDraft(a.scope, { id: typed.id, facets: [S] }), { statusCode: 400 });
});

test('BQ-27 HTTP + roles: the draft action needs jobs.edit (Crew 403, nothing written); drafts are per login; the page view model and data block carry only my draft', async () => {
  const a = await tenant('draft2@example.com');
  const m = await M.createMeasure(a.scope, { job_id: a.job.id });
  const crew = await member(a, 'draft2-crew@example.com', 'Crew');
  const refused = await crew.b.post(a.url, { action: 'draft', job_id: a.job.id, measure_id: m.id, base_revision: 1, facets: [S], edges: [] });
  assert.equal(refused.statusCode, 403); assert.match(refused.json().error, /jobs\.edit/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measure_drafts')).n), 0);
  const lead = await member(a, 'draft2-lead@example.com', 'Crew lead');
  assert.equal((await lead.b.post(a.url, { action: 'draft', job_id: a.job.id, measure_id: m.id, base_revision: 1, facets: [N], edges: [] })).statusCode, 200);
  const mine = await a.b.post(a.url, { action: 'draft', job_id: a.job.id, measure_id: m.id, base_revision: 1, facets: [S, N], edges: [], settings: { grid: true, rotation: 15 } });
  assert.equal(mine.statusCode, 200, mine.body); assert.equal(mine.json().result.facets, 2);
  const page = await a.b.get(`${a.url}&job=${a.job.id}&measure=${m.id}`);
  assert.deepEqual(page.json().extra.draft.facets.map(f => f.id), [S.id, N.id], 'the owner sees the owner\'s draft, not the crew lead\'s');
  assert.equal(page.json().extra.draft.settings.rotation, 15);
  const html = await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}&measure=${m.id}`);
  const data = JSON.parse(html.body.match(/<script type="application\/json" id="measure-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.draft.facets.length, 2);
  for (const cmd of ['grid', 'rotate-left', 'rotate-right', 'pitch-all', 'restore-draft', 'discard-draft']) assert.match(html.body, new RegExp(`data-cmd="${cmd}"`), cmd);
  assert.equal((await lead.b.get(`${a.url}&job=${a.job.id}&measure=${m.id}`)).json().extra.draft.facets[0].id, N.id);
  const gone = await a.b.post(a.url, { action: 'discard-draft', job_id: a.job.id, measure_id: m.id });
  assert.equal(gone.json().result.discarded, 1);
  assert.equal((await a.b.get(`${a.url}&job=${a.job.id}&measure=${m.id}`)).json().extra.draft, null);
});

test('BQ-27 geometry: grid snap lands corners on the grid (also turned with the map); apply pitch to all keeps locked facets', () => {
  const ring = [off(0.4, 0.3), off(9.7, 0.2), off(10.2, 7.6)];
  const snapped = G.snapToGrid(ring, O, 1);
  for (const p of snapped) { const [e, n] = G.enuFeet(O, p); assert.ok(Math.abs(e - Math.round(e)) < 0.01 && Math.abs(n - Math.round(n)) < 0.01, `${e},${n}`); }
  assert.deepEqual(snapped.map(p => G.enuFeet(O, p).map(v => Math.round(v))), [[0, 0], [10, 0], [10, 8]]);
  const turned = G.snapToGrid(ring, O, 2, 30);
  const t = 30 * Math.PI / 180;
  for (const p of turned) { const [e, n] = G.enuFeet(O, p); const u = (e * Math.cos(t) - n * Math.sin(t)) / 2, v = (e * Math.sin(t) + n * Math.cos(t)) / 2; assert.ok(Math.abs(u - Math.round(u)) < 0.01 && Math.abs(v - Math.round(v)) < 0.01); }
  const out = G.applyPitchToAll([{ id: 'a', pitch: 4, pitch_source: 'lidar', lidar: { rms_ft: 0.1 } }, { id: 'b', pitch: 7, pitch_locked: true, pitch_source: 'lidar' }], 9);
  assert.deepEqual(out.map(f => [f.pitch, f.pitch_source, f.lidar]), [[9, 'drawn', null], [7, 'lidar', undefined]]);
  assert.equal(G.applyPitchToAll(out, 99), out, 'an out-of-range pitch changes nothing');
});

// ---- headless page run ----
const STUBS = {
  'maplibre-gl': 'export class Marker { constructor(o) { this.o = o; } setLngLat(p) { this.p = p; return this; } setRotation(r) { this.r = r; return this; } addTo() { return this; } remove() {} } export class Map { constructor(o) { this.o = o; globalThis.__mapOptions = o; } on() {} once() {} getSource() { return null; } rotateTo(b) { globalThis.__bearing = b; } getCanvas() { return { style: {}, toDataURL: () => null }; } triggerRepaint() {} fitBounds() {} getCenter() { return { lat: 0, lng: 0 }; } }',
  'terra-draw': 'export class TerraDraw {} export class TerraDrawPolygonMode {} export class TerraDrawSelectMode {} export const ValidateNotSelfIntersecting = () => true;',
  'terra-draw-maplibre-gl-adapter': 'export class TerraDrawMapLibreGLAdapter {}',
};
register(`data:text/javascript,${encodeURIComponent(`const S = ${JSON.stringify(STUBS)};
export async function resolve(spec, ctx, next) { if (S[spec]) return { url: 'data:text/javascript,' + encodeURIComponent(S[spec]), shortCircuit: true }; return next(spec, ctx); }`)}`);
class El {
  constructor(tag, id = null) { this.tagName = tag; this.id = id; this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.hidden = false; this.textContent = ''; this.style = {}; this.classList = { toggle() {}, add() {}, remove() {} }; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  append(...k) { this.children.push(...k); }
  replaceChildren(...k) { this.children = k; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  closest() { return null; }
}
function fakePage(dataJson, post) {
  const ids = Object.fromEntries(['measure-data', 'measure-map', 'measure-msg', 'measure-draft', 'measure-facets', 'measure-totals', 'measure-waste', 'measure-edge', 'measure-edge-type', 'measure-edge-len'].map(i => [i, new El('div', i)]));
  ids['measure-data'].textContent = dataJson;
  const cmds = Object.fromEntries(['grid', 'restore-draft', 'discard-draft', 'save'].map(c => [c, new El('button')]));
  const toolbar = new El('div');
  globalThis.document = {
    getElementById: id => ids[id] || null,
    querySelector: sel => { if (sel === '.roofr-measure-tools') return toolbar; if (sel.startsWith('meta[name="csrf-token"]')) return { content: 'csrf' }; const m = /data-cmd="([\w-]+)"/.exec(sel); return m ? cmds[m[1]] || null : null; },
    querySelectorAll: () => [], addEventListener() {}, body: {}, createElement: tag => new El(tag),
  };
  globalThis.window = { addEventListener() {}, confirm: () => true };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.location = { origin: 'http://localhost' };
  globalThis.fetch = async (u, opts = {}) => { const body = JSON.parse(opts.body || '{}'); const out = await post(u, body); return { ok: out.statusCode < 400, status: out.statusCode, json: async () => out.json() }; };
  return { ids, cmds, toolbar };
}
let run = 0;
const loadPage = async () => import(`../public/field-measure.js?headless=${++run}`);
const waitFor = async (fn, ms = 4000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 50)); } };

test('BQ-27 headless: a change on the real page autosaves a draft; a reload restores it (facets, grid, rotation) and offers Discard; a stale draft is only offered', async () => {
  const a = await tenant('draft3@example.com');
  const m = await M.createMeasure(a.scope, { job_id: a.job.id });
  await M.saveMeasure(a.scope, { id: m.id, revision: 1, facets: [S, N], edges: [] });
  const html = async () => (await a.b.get(`/field/measure?project=${a.projectId}&job=${a.job.id}&measure=${m.id}`)).body.match(/<script type="application\/json" id="measure-data">([\s\S]*?)<\/script>/)[1];
  const posted = [];
  const post = async (u, body) => { posted.push(body); return a.b.post(`${u.replace('http://localhost', '')}`, body); };
  // 1st visit: no draft. Change the pitch of facet 1 → after the debounce the page posts action=draft with the change.
  let page = fakePage(await html(), post);
  await loadPage();
  assert.equal(page.ids['measure-draft'].textContent, '', 'no draft yet');
  assert.equal(page.ids['measure-facets'].children.length, 2);
  page.toolbar.listeners.click[0]({ target: { closest: () => ({ dataset: { cmd: 'grid' } }) } });
  page.toolbar.listeners.click[0]({ target: { closest: () => ({ dataset: { cmd: 'rotate-right' } }) } });
  page.ids['measure-facets'].listeners.change[0]({ target: { dataset: { pitch: S.id }, value: '9' } });
  await waitFor(() => posted.some(p => p.action === 'draft'));
  await waitFor(() => /Draft autosaved/.test(page.ids['measure-draft'].textContent));
  const sent = posted.find(p => p.action === 'draft');
  assert.deepEqual([sent.base_revision, sent.facets.find(f => f.id === S.id).pitch, sent.settings.grid, sent.settings.rotation], [2, 9, true, 15]);
  // Reload: the server's page carries the draft; the module draws it back without a click.
  page = fakePage(await html(), post);
  await loadPage();
  assert.match(page.ids['measure-draft'].textContent, /^Restored your autosaved draft \(2 facets\)/);
  assert.equal(page.cmds['discard-draft'].hidden, false); assert.equal(page.cmds['restore-draft'].hidden, true);
  assert.equal(globalThis.__mapOptions.bearing, 15, 'the rotation comes back'); assert.equal(page.cmds.grid.attrs['aria-pressed'], 'true', 'grid snap comes back on');
  const pitchSelect = page.ids['measure-facets'].children[0].children.find(c => c.tagName === 'select');
  assert.equal(pitchSelect.children.find(o => o.attrs.selected !== undefined).attrs.value, '9', 'the restored facet carries the drafted pitch');
  // A save on another tab moves the measure on: the next reload only offers the (now stale) draft.
  await M.saveMeasure(a.scope, { id: m.id, revision: 2, facets: [S], edges: [] });
  await M.saveDraft(a.scope, { id: m.id, base_revision: 2, facets: [S, N], edges: [] });
  page = fakePage(await html(), post);
  await loadPage();
  assert.match(page.ids['measure-draft'].textContent, /from revision 2 exists \(the measure is now revision 3\)/);
  assert.equal(page.cmds['restore-draft'].hidden, false);
  assert.equal(page.ids['measure-facets'].children.length, 1, 'the saved measure is shown, not the stale draft');
});
