// test/measure-lines-touch.phone.test.js - the "Draw lines" mode of the roof measure tool driven by real TOUCH input at phone size
// (headless Chrome, skipped when Chrome is not installed; same harness as r5b-measure-touch.phone.test.js).
// It taps Draw lines, taps three separate segments of a square (each segment is two taps, the next one starts on the end of the
// last), checks that nothing was joined into a facet and that the page says the shape is open, taps the middle of one line to
// select it (its length shows), then taps the fourth segment back onto the first corner: the loop closes into one facet whose
// area matches the map scale. Undo takes the facet away. Synthetic data only; the imagery proxy is stubbed to fail.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-lines-touch-'));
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
const metersPerPixel = (lat, zoom) => (40075016.686 / 512) * Math.cos((lat * Math.PI) / 180) / 2 ** zoom;
const expectedRoofSqft = (sidePx, lat, zoom, pitch) => { const side = sidePx * metersPerPixel(lat, zoom); return side * side * 10.763910417 * Math.sqrt(1 + (pitch / 12) ** 2); };

test('phone touch: Draw lines makes separate segments, open lines count for nothing, a line can be selected, and closing the loop makes one facet', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async (t) => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'linestouch@example.com', password: 'longenough123', workspaceName: 'Lines Touch Roofing' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'linestouch.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Rita Roof', address: '1427 Maple Lane, Richmond, KY 40475' });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.7479, -84.2947, job.id]);
  const m = await measure.createMeasure(scope, { job_id: job.id });

  const realFetch = measureRouteDeps.fetch;
  measureRouteDeps.fetch = () => Promise.reject(new Error('stub: no imagery in this test'));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    await phone.open(`${base}/field/measure?project=${projectId}&job=${job.id}&measure=${m.id}`, 1500);
    const gl = await phone.evaluate("(() => { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); })()");
    if (!gl && process.env.CI) assert.fail('CI must run this phone test: this Chrome cannot make a WebGL context, so the map cannot draw');
    if (!gl) return t.skip('this Chrome cannot make a WebGL context, so the map cannot draw; the touch flow was not exercised');

    const tap = async (x, y) => {
      await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 0, radiusX: 2, radiusY: 2, force: 1 }] });
      await sleep(70);
      await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(350);
    };
    const center = (sel) => phone.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    const tapSel = async (sel) => { await center(sel); await sleep(150); const c = await center(sel); await tap(c.x, c.y); };
    const waitFor = async (expr, ms = 20000, what = expr) => { const end = Date.now() + ms; for (;;) { const v = await phone.evaluate(expr); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(250); } };
    const facets = () => phone.evaluate("document.querySelectorAll('#measure-facets li[data-id]').length");

    await waitFor("!!document.querySelector('#measure-map canvas')", 30000, 'the map canvas');
    const b = await center('[data-tool="lines"]');
    assert.ok(b.h >= 24 && b.w >= 24, `Draw lines is ${Math.round(b.w)} x ${Math.round(b.h)} px, too small for a finger`);
    let drawing = false;
    for (let i = 0; i < 20 && !drawing; i += 1) {
      await tapSel('[data-tool="lines"]');
      await sleep(500);
      drawing = await phone.evaluate("document.querySelector('#measure-map canvas').style.cursor === 'crosshair' && document.querySelector('[data-tool=\"lines\"]').getAttribute('aria-pressed') === 'true'");
    }
    assert.ok(drawing, 'Draw lines by touch starts the line tool');
    assert.equal(await phone.evaluate("document.querySelector('[data-cmd=\"close-shape\"]').hidden"), false, 'Close shape shows in this mode');

    await center('#measure-map'); await sleep(250);
    const geo = await phone.evaluate(`(() => { const d = JSON.parse(document.getElementById('measure-data').textContent); const r = document.querySelector('#measure-map').getBoundingClientRect(); return { lat: d.center.lat, zoom: d.center.zoom, minZ: d.imagery.min_z, maxZ: d.imagery.max_z, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    const zoom = Math.min(geo.maxZ + 1, Math.max(geo.minZ, geo.zoom));
    const SIDE = 160;
    assert.ok(geo.w >= SIDE + 40 && geo.h >= SIDE + 40, `the map (${Math.round(geo.w)} x ${Math.round(geo.h)}) is big enough to draw on`);
    const c = [[-SIDE / 2, -SIDE / 2], [SIDE / 2, -SIDE / 2], [SIDE / 2, SIDE / 2], [-SIDE / 2, SIDE / 2]].map(([dx, dy]) => [geo.x + dx, geo.y + dy]);

    await phone.evaluate("window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message))); window.addEventListener('unhandledrejection', (e) => window.__errs.push(String(e.reason)));");
    // Three segments; the second and third each start on the end of the one before.
    await tap(...c[0]); await tap(...c[1]);
    await tap(...c[1]); await tap(...c[2]);
    await tap(...c[2]); await tap(...c[3]);
    await waitFor("document.getElementById('measure-lines-hint').textContent.includes('3 open lines')", 8000, 'the open-lines hint').catch(async (e) => {
      throw new Error(`${e.message}; page says: msg="${await phone.evaluate("document.getElementById('measure-msg').textContent")}" hint="${await phone.evaluate("document.getElementById('measure-lines-hint').textContent")}" cursor=${await phone.evaluate("document.querySelector('#measure-map canvas').style.cursor")}`);
    });
    assert.equal(await facets(), 0, 'three lines are not joined into a facet');
    assert.equal(await phone.evaluate("(() => { const th = [...document.querySelectorAll('#measure-totals th')].find((e) => /area/i.test(e.textContent)); return Number(th.nextElementSibling.textContent.replace(/,/g, '')); })()"), 0, 'open lines add no area');

    // Tap the middle of the first line: it is selected and its length shows (plan feet from the map scale).
    await tap((c[0][0] + c[1][0]) / 2, c[0][1]);
    const wantFt = SIDE * metersPerPixel(geo.lat, zoom) * 3.280839895;
    await waitFor("!document.getElementById('measure-edge-ft').disabled && Number(document.getElementById('measure-edge-ft').value) > 0", 8000, 'the selected line length').catch(async (e) => {
      throw new Error(`${e.message}; page says: msg="${await phone.evaluate("document.getElementById('measure-msg').textContent")}" hint="${await phone.evaluate("document.getElementById('measure-lines-hint').textContent")}" ft="${await phone.evaluate("document.getElementById('measure-edge-ft').value + '/' + document.getElementById('measure-edge-ft').disabled")}" len="${await phone.evaluate("document.getElementById('measure-edge-len').textContent")}" errors=${await phone.evaluate('JSON.stringify(window.__errs)')}`);
    });
    const shownFt = Number(await phone.evaluate("document.getElementById('measure-edge-ft').value"));
    assert.ok(Math.abs(shownFt - wantFt) / wantFt < 0.03, `selected line is ${shownFt} ft, expected about ${wantFt.toFixed(1)} ft`);

    // The fourth segment ends on the first corner: the loop closes into one facet with the right area.
    await tap(...c[3]); await tap(...c[0]);
    await waitFor("document.querySelectorAll('#measure-facets li[data-id]').length === 1", 8000, 'the closed facet in the list');
    const text = await phone.evaluate("document.querySelector('#measure-facets li[data-id]').textContent");
    const shown = Number((/([\d,]+)\s*sq ft/.exec(text) || [])[1]?.replace(/,/g, ''));
    const want = expectedRoofSqft(SIDE, geo.lat, zoom, 6);
    assert.ok(Math.abs(shown - want) / want < 0.03, `facet area ${shown} sq ft, expected about ${Math.round(want)} sq ft (${text.trim().slice(0, 80)})`);
    assert.equal(await phone.evaluate("document.getElementById('measure-lines-hint').textContent"), '', 'no open-lines warning once the loop is closed');

    await tapSel('[data-cmd="undo"]');
    await waitFor("document.querySelectorAll('#measure-facets li[data-id]').length === 0", 8000, 'Undo to remove the facet');
    assert.equal(await phone.evaluate('document.documentElement.scrollWidth > 390'), false, 'the page does not scroll sideways at 390 px');
  } finally { measureRouteDeps.fetch = realFetch; await phone.close(); }
});
