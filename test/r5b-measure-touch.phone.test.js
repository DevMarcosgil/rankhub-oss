// test/r5b-measure-touch.phone.test.js - R5b (Roofr parity row 48, "Mobile DIY"): the roof draw tool driven by real TOUCH input at
// phone size, in headless Chrome (skipped when Chrome is not installed). Touch is dispatched through the DevTools protocol
// (Input.dispatchTouchEvent) on a 390 x 844 page with touch emulation on, so the page sees touchstart / touchend and the pointer
// events a finger makes (pointerType "touch"), not mouse clicks.
// It taps Draw facet, taps four corners of a square on the map, taps the first corner again to close it, then checks the facet
// that appears and its area against the map scale, taps Undo, and checks the facet is gone. Synthetic data only.
// The imagery tile proxy is made SLOW on purpose (every tile waits 25 s): the draw tool must start and work while the imagery is
// still loading. Before the fix in public/field-measure.js the page started Terra Draw only on MapLibre's 'load' event, which waits
// for the tiles, so with slow imagery every draw tap did nothing.
// The map needs WebGL; when this Chrome cannot make a WebGL context the test is skipped with that reason instead of passing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r5b-touch-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const measure = await import('../src/field/measure.js');
const { measureRouteDeps } = await import('../src/routes/measure.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const hasChrome = fs.existsSync(DEFAULT_CHROME);
// In CI (GitHub Actions sets CI=true; the workflow installs Chrome and exports CHROME) a missing Chrome or WebGL is a failure, never a skip.
if (process.env.CI && !hasChrome) throw new Error(`CI must run this phone test: Chrome not found at ${DEFAULT_CHROME} (set CHROME)`);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

// Plan area of a square drawn on the screen: side in pixels, the map's zoom and latitude. MapLibre's world is 512 px wide at zoom 0.
export const metersPerPixel = (lat, zoom) => (40075016.686 / 512) * Math.cos((lat * Math.PI) / 180) / 2 ** zoom;
export const expectedRoofSqft = (sidePx, lat, zoom, pitch) => {
  const side = sidePx * metersPerPixel(lat, zoom);
  return side * side * 10.763910417 * Math.sqrt(1 + (pitch / 12) ** 2);
};

test('the expected-area helper itself: 160 px at zoom 20 near Richmond KY, 6/12 pitch, is about 1,000 to 1,100 sq ft (guards the test from drifting)', () => {
  const a = expectedRoofSqft(160, 37.7479, 20, 6);
  assert.ok(a > 1000 && a < 1150, String(a));
  assert.ok(expectedRoofSqft(160, 37.7479, 20, 12) > a, 'a steeper pitch is a larger roof');
});

test('phone touch: tap Draw facet, tap four corners, tap the first corner to close, get one facet with the right area; Undo removes it', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async (t) => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'touch@example.com', password: 'longenough123', workspaceName: 'Touch Roofing' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'touch.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Rita Roof', address: '1427 Maple Lane, Richmond, KY 40475' });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.7479, -84.2947, job.id]);
  const m = await measure.createMeasure(scope, { job_id: job.id });

  const realFetch = measureRouteDeps.fetch; let slowHits = 0;
  measureRouteDeps.fetch = () => new Promise((_, reject) => { slowHits += 1; setTimeout(() => reject(new Error('stub: imagery too slow')), 25000); });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  // Software WebGL so a headless runner with no GPU can still draw the map.
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    await phone.open(`${base}/field/measure?project=${projectId}&job=${job.id}&measure=${m.id}`, 1500);
    const gl = await phone.evaluate("(() => { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); })()");
    if (!gl && process.env.CI) assert.fail('CI must run this phone test: this Chrome cannot make a WebGL context, so the map cannot draw');
    if (!gl) return t.skip('this Chrome cannot make a WebGL context, so the map cannot draw; the touch flow was not exercised');

    // Touch emulation is really on, and the page is phone sized.
    assert.equal(await phone.evaluate('navigator.maxTouchPoints > 0'), true, 'touch emulation is on');
    assert.equal(await phone.evaluate('window.innerWidth'), 390);

    const tap = async (x, y) => {
      await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 0, radiusX: 2, radiusY: 2, force: 1 }] });
      await sleep(70);
      await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(300);
    };
    const center = (sel) => phone.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, left: r.left, top: r.top }; })()`);
    const tapSel = async (sel) => { const c = await center(sel); await sleep(150); const c2 = await center(sel); await tap(c2.x, c2.y); return c2; };
    const waitFor = async (expr, ms = 20000, what = expr) => { const end = Date.now() + ms; for (;;) { const v = await phone.evaluate(expr); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(250); } };

    await waitFor("!!document.querySelector('#measure-map canvas')", 30000, 'the map canvas');
    // The toolbar buttons are finger sized.
    for (const sel of ['[data-tool="polygon"]', '[data-cmd="undo"]']) {
      const b = await center(sel);
      assert.ok(b.h >= 24 && b.w >= 24, `${sel} is ${Math.round(b.w)} x ${Math.round(b.h)} px, too small for a finger`);
    }
    // Press Draw facet by touch until Terra Draw is in polygon mode (its cursor becomes a crosshair); it may still be starting up.
    let drawing = false;
    for (let i = 0; i < 20 && !drawing; i += 1) {
      await tapSel('[data-tool="polygon"]');
      await sleep(500);
      drawing = await phone.evaluate("document.querySelector('#measure-map canvas').style.cursor === 'crosshair' && document.querySelector('[data-tool=\"polygon\"]').getAttribute('aria-pressed') === 'true'");
    }
    assert.ok(drawing, 'Draw facet by touch puts Terra Draw into polygon mode');
    assert.equal(await phone.evaluate("document.querySelectorAll('#measure-facets li[data-id]').length"), 0, 'no facet before drawing');

    // Record what kind of pointer the map receives.
    await phone.evaluate("(() => { window.__ptypes = []; const c = document.querySelector('#measure-map canvas'); for (const t of ['pointerdown', 'pointerup']) c.addEventListener(t, (e) => window.__ptypes.push(e.pointerType), true); })()");

    await center('#measure-map'); await sleep(250); // the whole map on screen, so every corner tap lands on it
    const geo = await phone.evaluate(`(() => { const d = JSON.parse(document.getElementById('measure-data').textContent); const r = document.querySelector('#measure-map').getBoundingClientRect(); return { lat: d.center.lat, zoom: d.center.zoom, minZ: d.imagery.min_z, maxZ: d.imagery.max_z, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    const zoom = Math.min(geo.maxZ + 1, Math.max(geo.minZ, geo.zoom));
    const SIDE = 160;
    assert.ok(geo.w >= SIDE + 40 && geo.h >= SIDE + 40, `the map (${Math.round(geo.w)} x ${Math.round(geo.h)}) is big enough to draw on`);
    const corners = [[-SIDE / 2, -SIDE / 2], [SIDE / 2, -SIDE / 2], [SIDE / 2, SIDE / 2], [-SIDE / 2, SIDE / 2]].map(([dx, dy]) => [geo.x + dx, geo.y + dy]);
    for (const [x, y] of corners) await tap(x, y);
    assert.equal(await phone.evaluate("document.querySelectorAll('#measure-facets li[data-id]').length"), 0, 'four corners tapped: the facet is still open');
    await tap(corners[0][0], corners[0][1]); // the first corner again closes it
    await waitFor("document.querySelectorAll('#measure-facets li[data-id]').length === 1", 8000, 'the closed facet in the list');

    const types = await phone.evaluate('window.__ptypes');
    assert.ok(types.length >= 10 && types.every((x) => x === 'touch'), `the map saw only touch pointers: ${JSON.stringify(types)}`);
    const text = await phone.evaluate("document.querySelector('#measure-facets li[data-id]').textContent");
    const shown = Number((/([\d,]+)\s*sq ft/.exec(text) || [])[1]?.replace(/,/g, ''));
    const want = expectedRoofSqft(SIDE, geo.lat, zoom, 6);
    assert.ok(Math.abs(shown - want) / want < 0.03, `facet area ${shown} sq ft, expected about ${Math.round(want)} sq ft from the map scale (${text.trim().slice(0, 80)})`);
    const total = await phone.evaluate("(() => { const th = [...document.querySelectorAll('#measure-totals th')].find((e) => /area/i.test(e.textContent)); return th ? Number(th.nextElementSibling.textContent.replace(/,/g, '')) : null; })()");
    assert.ok(total != null && Math.abs(total - shown) <= 1, `the totals table (${total}) agrees with the facet (${shown})`);
    assert.equal(await phone.evaluate("document.querySelector('#measure-facets li[data-id]').textContent.includes('Facet 1')"), true);

    // Undo by touch removes it.
    await tapSel('[data-cmd="undo"]');
    await waitFor("document.querySelectorAll('#measure-facets li[data-id]').length === 0", 8000, 'Undo to remove the facet');

    const overflow = await phone.evaluate('document.documentElement.scrollWidth > 390');
    assert.equal(overflow, false, 'the page does not scroll sideways at 390 px while drawing');
    assert.ok(slowHits > 0, 'the page really asked the (slow) imagery proxy for tiles, so the draw ran while imagery was still loading');
  } finally { measureRouteDeps.fetch = realFetch; await phone.close(); }
});
