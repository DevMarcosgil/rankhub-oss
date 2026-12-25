// test/field.measure.image-tracer.browser.test.js — measure tracer fixes (2026-10-30), in a real headless Chrome (CDP, like the
// phone tests). The regression that cost a morning: Trace facet → corners → Close facet → Trace facet → corners → Close facet
// must give TWO facets (the old handler toggled draw mode off on the second Trace click). Also: a corner clicked near an
// existing corner snaps to it so the shared side is one ridge edge (no double count); Enter closes; Rotate right turns the
// picture and the corners with it; unsaved tracing survives a reload through the browser stash and is offered back; the
// report-options form asks before leaving unsaved tracing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-tracer-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const measure = await import('../src/field/measure.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { config } = await import('../src/config.js');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function png(w, h) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4)]);
}

test('image tracer in Chrome: two facets in a row, snapped shared ridge, Enter closes, rotate, stash + restore, guarded forms', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'tracer@example.com', password: 'longenough123', workspaceName: 'Tracer Roofing' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'tracer.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Phil F', address: '66 Montgomery Rd, Crown City OH' });
  // A 1x1 PNG header is enough for the server; the browser needs a decodable picture, so a real tiny PNG is written with zlib.
  const zlib = await import('node:zlib');
  const w = 600, h = 400; const raw = Buffer.alloc((w * 3 + 1) * h, 0xee); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (~c) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const realPng = Buffer.concat([png(1, 1).subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const m = await measure.createImageMeasure(scope, { job_id: job.id, image: { buffer: realPng, filename: 'sketch.png' } });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base; // the page's own fetch carries this Origin (checked against APP_URL)
  const phone = await launchPhone({ width: 1200, height: 900, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    const url = `${base}/field/measure?project=${projectId}&job=${job.id}&measure=${m.id}`;
    await phone.open(url, 1200);
    // Helpers that run in the page: click the canvas at image pixel (x, y); press a toolbar button by its label; read state.
    const prelude = `
      const cv = document.getElementById('img-canvas');
      // The rectangle is read per event: focusing the Distance field and a wrapping status line both move the canvas.
      const at = (x, y) => { const r = cv.getBoundingClientRect(); return { clientX: r.left + x * r.width / cv.width, clientY: r.top + y * r.height / cv.height, bubbles: true, cancelable: true }; };
      const click = (x, y) => cv.dispatchEvent(new MouseEvent('click', at(x, y)));
      const move = (x, y) => cv.dispatchEvent(new PointerEvent('pointermove', { ...at(x, y), pointerType: 'mouse' }));
      const btn = (t) => [...document.querySelectorAll('.r13-image-measure button')].find((b) => b.textContent.trim().startsWith(t)).click();
      const facets = () => [...document.querySelectorAll('#img-facets li[data-facet]')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim());
      const totals = () => Object.fromEntries([...document.querySelectorAll('#img-totals tr')].map((tr) => [tr.children[0].textContent, Number(tr.children[1]?.textContent)]));
      const msgOf = () => document.getElementById('img-msg').textContent;`;
    const run = (body) => phone.evaluate(`(async () => { ${prelude} ${body} })()`);
    assert.equal(await phone.evaluate("document.getElementById('img-canvas').width"), 600, 'canvas is the picture');

    // Scale: 100 px = 10 ft. Then facet 1 (a 200 x 100 px rectangle = 20 x 10 ft) and facet 2 sharing its bottom side, with
    // the two shared corners clicked 4 px off so snapping has to do the work.
    const r1 = await run(`
      btn('Set scale'); click(100, 50); click(200, 50); const len = document.getElementById('img-ref-len'); len.value = '10'; len.dispatchEvent(new Event('input', { bubbles: true }));
      btn('Trace facet'); click(100, 100); click(300, 100); click(300, 200); click(100, 200); btn('Close facet');
      const after1 = facets().length;
      btn('Trace facet'); click(104, 203); click(297, 197); click(300, 300); click(100, 300);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      return { after1, after2: facets().length, facets: facets(), totals: totals(), msg: msgOf(), pressed: document.querySelector('[data-img="draw"]').getAttribute('aria-pressed') };`);
    assert.equal(r1.after1, 1, 'first facet closes');
    assert.equal(r1.after2, 2, 'the second Trace facet after a Close facet still traces (the toggle bug)');
    assert.equal(r1.pressed, 'true', 'still in draw mode for the next plane');
    // The canvas is shown a couple of CSS px wider than its bitmap, so clicks land within a pixel: 2 % tolerance.
    const sqft = (row) => Number(/(\d+) sq ft/.exec(row)?.[1]);
    const near = (got, want, pct, what) => assert.ok(Math.abs(got - want) <= want * pct, `${what}: ${got} vs ${want}`);
    near(sqft(r1.facets[0]), 223.6, 0.02, '20 x 10 ft at 6/12');
    near(sqft(r1.facets[1]), 223.6, 0.02, 'snapped second facet is the same size');
    near(r1.totals['Ridge (ft)'], 20, 0.02, `the shared side is one 20 ft ridge, not two: ${JSON.stringify(r1.totals)}`);
    near(r1.totals['Eave (ft)'], 80, 0.02, 'outer sides default to eave: 20 + 10 + 10 + 10 + 10 + 20');

    // Tag edges: pick the shared side, press 1 (eave) then click the Ridge chip; status confirms the type.
    const r2 = await run(`
      btn('Tag edges'); click(200, 200); const picked = msgOf();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })); const asEave = totals()['Ridge (ft)'];
      [...document.querySelectorAll('#img-edge-chips button')].find((b) => b.dataset.type === 'ridge').click();
      return { picked, asEave, ridge: totals()['Ridge (ft)'], msg: msgOf(), chip: document.querySelector('#img-edge-chips button[data-type="ridge"]').getAttribute('aria-pressed') };`);
    assert.match(r2.picked, /Edge (19\.\d|20(\.\d)?) ft \(Ridge\)/, r2.picked); assert.equal(r2.asEave, 0); near(r2.ridge, 20, 0.02, 'ridge back');
    assert.match(r2.msg, /→ Ridge ✓/); assert.equal(r2.chip, 'true');

    // Rotate right: the canvas turns (400 x 600), the corners turn with it, areas and lengths are unchanged.
    const r3 = await run(`btn('Rotate right'); return { w: cv.width, h: cv.height, totals: totals(), facets: facets() };`);
    assert.equal(r3.w, 400); assert.equal(r3.h, 600);
    near(r3.totals['Ridge (ft)'], 20, 0.02, 'ridge after rotate'); near(sqft(r3.facets[0]), 223.6, 0.02, 'area after rotate');

    // Unsaved work: the stash is written; reload offers it back; Restore brings both facets and the rotation.
    await sleep(600);
    const stash = await phone.evaluate(`JSON.parse(localStorage.getItem('rankhub.measure-image.${m.id}'))`);
    assert.equal(stash.facets.length, 2); assert.equal(stash.rotation, 90);
    await phone.open(url, 1200);
    const offer = await phone.evaluate("document.getElementById('img-draft').textContent");
    assert.match(offer, /Unsaved tracing .*2 facets/);
    const r4 = await run(`btn('Restore it'); await new Promise((r) => setTimeout(r, 100)); return { n: facets().length, w: cv.width, totals: totals() };`);
    assert.equal(r4.n, 2); assert.equal(r4.w, 400); near(r4.totals['Ridge (ft)'], 20, 0.02, 'ridge after restore');

    // The other forms on the page ask before leaving unsaved tracing (confirm declined = stays).
    const guarded = await phone.evaluate(`(() => { window.confirm = () => false; const f = document.querySelector('form.lane4-options'); let prevented = false; f.addEventListener('submit', (e) => { prevented = e.defaultPrevented; e.preventDefault(); }); f.requestSubmit(); return prevented; })()`);
    assert.equal(guarded, true, 'report-options submit is stopped while tracing is unsaved');

    // Save measure: the server recomputes the same numbers; the stash is cleared; the page reopens rotated.
    const r5 = await run(`btn('Save measure'); for (let i = 0; i < 100 && /Saving/.test(msgOf()); i++) await new Promise((r) => setTimeout(r, 150)); return msgOf();`);
    assert.match(r5, /Saved: 4\.[3-6]\d? squares/, r5);
    await sleep(1500);
    assert.equal(await phone.evaluate(`localStorage.getItem('rankhub.measure-image.${m.id}')`), null, 'stash cleared after save');
    const saved = await measure.readMeasure(scope, m.id);
    assert.equal(saved.revision, 2); assert.equal(saved.image_scale.rotation, 90); near(saved.totals.ridge_ft, 20, 0.02, 'server ridge'); assert.equal(saved.facets.length, 2);
    assert.equal(await phone.evaluate("document.getElementById('img-canvas').width"), 400, 'reopened in the saved rotation');
  } finally { config.appUrl = appUrl; await phone.close(); }
});
