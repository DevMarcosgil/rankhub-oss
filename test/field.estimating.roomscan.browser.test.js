// test/field.estimating.roomscan.browser.test.js (plan 2026-11-14, step 1), in a real headless Chrome over CDP like the other sketch tests.
// Import scan on the floor-plan Sketch: a RoomPlan scan file (4 x 3 m, one door, one window) becomes one room; Save turns it into an estimate
// area with the scanned floor, walls and openings. The iPhone Scan room button stays hidden in a desktop browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-roomscan-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const est = await import('../src/field/estimating.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { config } = await import('../src/config.js');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

function surf(id, w, h, x, y, z, a, extra = {}) {
  const c = Math.cos(a); const s = Math.sin(a);
  return { id, dims: [w, h, 0.1], t: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, x, y, z, 1], ...extra };
}
const SCAN = {
  walls: [surf('N', 4, 2.5, 2, 1.25, 0, 0), surf('S', 4, 2.5, 2, 1.25, 3, 0), surf('E', 3, 2.5, 4, 1.25, 1.5, Math.PI / 2), surf('W', 3, 2.5, 0, 1.25, 1.5, Math.PI / 2)],
  doors: [surf('D1', 0.9, 2.0, 1, 1.0, 3, 0, { parent: 'S' })],
  windows: [surf('W1', 1.2, 1.0, 4, 1.5, 1.5, Math.PI / 2)],
};

test('Import scan in Chrome: a RoomPlan file becomes a room, and Save makes it an estimate area', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'scan@example.com', password: 'longenough123', workspaceName: 'Scan' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'scan.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Sam Scan', address: '1 Test Rd, Richmond KY' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Water loss', kind: 'structure' });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width: 1200, height: 900, mobile: false, scale: 1, args: [
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--disable-quic',
  ] });
  const openSketch = async (url, settle) => {
    await phone.open(url, settle);
    await phone.evaluate(`(() => {
      const more = document.getElementById('sk-more-draw-tools');
      if (!more.open) more.querySelector('summary').click();
      return true;
    })()`);
    assert.equal(await phone.evaluate(`document.querySelector('label[for="sk-scan-file"]').checkVisibility()`), true, 'More drawing tools exposes Import scan');
  };
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    await openSketch(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=sketch&kind=floor`, 1500);
    const ui = await phone.evaluate(`({ scanBtnHidden: document.getElementById('sk-scan-room')?.hidden, file: !!document.getElementById('sk-scan-file') })`);
    assert.deepEqual(ui, { scanBtnHidden: true, file: true }, 'Import scan is there; Scan room only shows in the iPhone app');

    await phone.evaluate(`(() => {
      const input = document.getElementById('sk-scan-file');
      const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(JSON.stringify(SCAN))}], 'scan.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(800);
    const msg = await phone.evaluate(`document.querySelector('[role=status], .sk-msg, #sk-msg')?.textContent || document.body.innerText.match(/Scanned room placed[^\\n]*/)?.[0] || ''`);
    assert.match(msg, /Scanned room placed: 4 walls, 2 doors and windows/, `message: ${msg}`);

    await phone.evaluate(`document.getElementById('sk-save').click(); true`);
    for (let i = 0; i < 30; i++) {
      const rows = await q('SELECT name, geometry FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
      if (rows.length) break;
      await sleep(300);
    }
    const [area] = await q('SELECT kind, name, geometry FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    assert.ok(area, 'Save made an area');
    const g = typeof area.geometry === 'string' ? JSON.parse(area.geometry) : area.geometry;
    assert.equal(area.kind, 'room');
    assert.equal(area.name, 'Scanned room');
    assert.ok(Math.abs(Number(g.floor_sf) - (13 + 1 / 12) * (9 + 10 / 12)) < 0.05, `floor ${g.floor_sf}`);
    assert.ok(Math.abs(Number(g.height_ft) - 8.17) < 0.01, `ceiling ${g.height_ft}`);
    assert.equal((g.openings || []).length, 2, `openings ${JSON.stringify(g.openings)}`);
    // Fresh browser checks exercise the UI boundary; Capacitor here is a synthetic bridge, not physical LiDAR.
    const waitFor = async (expression, label) => {
      for (let i = 0; i < 80; i++) { if (await phone.evaluate(expression)) return; await sleep(100); }
      assert.fail(label);
    };
    const message = () => phone.evaluate(`document.getElementById('sk-msg')?.textContent || ''`);
    const importScan = async () => phone.evaluate(`(() => {
      const input = document.getElementById('sk-scan-file'); const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(JSON.stringify(SCAN))}], 'scan.json')); input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true })); return true;
    })()`);
    await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.roomLabels = {};
      const clear = CanvasRenderingContext2D.prototype.clearRect;
      CanvasRenderingContext2D.prototype.clearRect = function(...args) { if (this.canvas.classList.contains('plan-canvas')) window.roomLabels = {}; return clear.apply(this,args); };
      const text = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function(value,x,y,...rest) {
        if (this.canvas.classList.contains('plan-canvas') && /^Scanned room/.test(String(value))) {
          const p = new DOMPoint(x,y).matrixTransform(this.getTransform());
          window.roomLabels[value] = {x:p.x/devicePixelRatio,y:p.y/devicePixelRatio,width:this.measureText(value).width};
        }
        return text.call(this,value,x,y,...rest);
      };
      window.scanCalls = 0;
      window.copies = [];
      window.Capacitor = { isNativePlatform: () => true, Plugins: { RoomScan: {
        isSupported: async () => { if (location.search.includes('support-error')) throw new Error('Synthetic support error'); return { supported: !location.search.includes('unsupported') }; },
        listSnapshots: async () => ({ snapshots: window.copies }),
        scan: () => { window.scanCalls++; return new Promise((resolve, reject) => { window.finishScan = resolve; window.failScan = reject; }); }
      } } };
    ` });
    await waitFor(`location.search.includes('plan=')`, 'first Save should open its persisted plan');
    const persistedUrl = await phone.evaluate('location.href');
    await openSketch(persistedUrl);
    await waitFor(`document.getElementById('sk-scan-room')?.hidden === false`, 'supported native bridge exposes scan');
    assert.match(await phone.evaluate("document.getElementById('sk-data').textContent"), /Scanned room/, 'saved room is present in reopened sketch data');
    await phone.evaluate(`document.getElementById('sk-scan-room').click(); document.getElementById('sk-scan-room').click(); true`);
    assert.equal(await phone.evaluate('window.scanCalls'), 1, 'native scan is single-flight');
    await phone.evaluate('window.copies = [{id:"room-copy",name:"Room 1"}]; window.finishScan({cancelled:true,savedRooms:1}); true');
    await waitFor(`!document.getElementById('sk-scan-room').disabled`, 'cancel releases scan control');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), true, 'cancel leaves saved drawing clean');
    await waitFor(`document.getElementById('sk-device-list').textContent.includes('Room 1')`, 'processed room can be recovered immediately after cancellation');
    await phone.evaluate(`document.getElementById('sk-scan-room').click(); window.failScan(new Error('Synthetic capture failure')); true`);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('Synthetic capture failure')`, 'capture error is visible');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), true, 'failed capture leaves saved drawing clean');
    const malformed = structuredClone(SCAN); malformed.walls[0].id = { toString: null };
    await phone.evaluate(`(() => {
      const input = document.getElementById('sk-scan-file'); const dt = new DataTransfer();
      dt.items.add(new File([${JSON.stringify(JSON.stringify(malformed))}], 'invalid-id.json'));
      input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); return true;
    })()`);
    await waitFor(`document.getElementById('sk-msg').dataset.kind === 'error' && !document.getElementById('sk-msg').textContent.includes('Synthetic capture failure')`, 'malformed wall identifier produces visible import error');
    assert.equal(await phone.evaluate(`document.getElementById('sk-scan-file').disabled`), false, 'failed import unlocks file control');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), true, 'failed import preserves clean drawing');
    await importScan();
    await waitFor(`!document.getElementById('sk-save').disabled`, 'import changes the drawing');
    await phone.evaluate(`document.getElementById('sk-undo').click(); true`);
    await phone.evaluate(`document.getElementById('sk-redo').click(); true`);
    // Hold the actual local POST before it is sent, then deliver the capture during Save.
    await phone.evaluate(`(() => { const realFetch = window.fetch; window.fetch = async (url, opts) => {
      if (opts?.method === 'POST' && JSON.parse(opts.body).action === 'sketch-save') {
        await new Promise(resolve => { window.releaseSave = resolve; });
      }
      return realFetch(url, opts);
    }; document.getElementById('sk-scan-room').click(); document.getElementById('sk-save').click(); return true; })()`);
    await waitFor(`typeof window.releaseSave === 'function'`, 'Save request is held');
    await phone.evaluate(`window.finishScan({room:${JSON.stringify(SCAN)}}); true`);
    await waitFor(`!document.getElementById('sk-msg').textContent.includes('Saving...')`, 'scan result reports busy state');
    assert.match(await message(), /saving|Save.*finish/i, 'busy import explains why it was not placed');
    assert.doesNotMatch(await message(), /Scanned room placed/, 'busy import must never claim success');
    await phone.evaluate('window.releaseSave(); true');
    await waitFor(`document.getElementById('sk-msg').textContent.startsWith('Saved.')`, 'held save completes');
    await openSketch(persistedUrl);
    const areas = await q('SELECT id FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    assert.equal(areas.length, 2, 'original plus imported room persist, rejected busy result adds no duplicate');
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(300);
    await phone.evaluate("document.getElementById('sk-fit').click(); true");
    await sleep(200);
    const viewport = await phone.evaluate(`({labels:Object.values(window.roomLabels).sort((a,b)=>a.x-b.x),width:document.querySelector('#sk-root canvas').clientWidth,height:document.querySelector('#sk-root canvas').clientHeight})`);
    assert.equal(viewport.labels.length, 2, 'both saved room labels are painted');
    const [left,right] = viewport.labels;
    const separation = right.x-left.x;
    assert.ok(separation > (left.width+right.width)/2+8, 'phone Fit makes room labels readable without overlap');
    const halfWidth = separation * (13+1/12) / (2*(17+1/12));
    const halfHeight = separation * (9+10/12) / (2*(17+1/12));
    assert.ok(left.x-halfWidth >= 12 && right.x+halfWidth <= viewport.width-12, 'entire room geometry fits horizontally');
    assert.ok(left.y-halfHeight >= 12 && left.y+halfHeight <= viewport.height-12, 'entire room geometry fits vertically');
    const readView = () => phone.evaluate(`({labels:Object.values(window.roomLabels).sort((a,b)=>a.x-b.x),width:document.querySelector('#sk-root canvas').clientWidth,height:document.querySelector('#sk-root canvas').clientHeight})`);
    const assertPreserved = (before, after, label) => {
      assert.ok(Math.abs((after.labels[1].x-after.labels[0].x)-(before.labels[1].x-before.labels[0].x)) < 1, `${label}: scale survives resize`);
      assert.ok(Math.abs((after.labels[0].x-after.width/2)-(before.labels[0].x-before.width/2)) < 1, `${label}: world center survives resize`);
    };
    await phone.evaluate("document.getElementById('sk-root').scrollIntoView({block:'center'}); true");
    await sleep(100);
    let bounds = await phone.evaluate(`(() => { const r=document.querySelector('#sk-root canvas').getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; })()`);
    const touch = (type, points) => phone.send('Input.dispatchTouchEvent', {type,touchPoints:points.map((p,i)=>({x:p[0],y:p[1],id:i+1,radiusX:2,radiusY:2,force:1}))});
    const origin = [bounds.x+bounds.w/2,bounds.y+bounds.h*0.8];
    await touch('touchStart',[origin]); await touch('touchMove',[[origin[0]+30,origin[1]+10]]); await touch('touchEnd',[]);
    await sleep(150);
    const panned = await readView();
    assert.ok(Math.abs(panned.labels[0].x-left.x)>15, 'touch drag actually pans blank canvas');
    await phone.send('Emulation.setDeviceMetricsOverride', {width:430,height:844,deviceScaleFactor:1,mobile:true}); await sleep(200);
    assertPreserved(panned,await readView(),'pan');
    await phone.evaluate("document.getElementById('sk-fit').click(); document.getElementById('sk-root').scrollIntoView({block:'center'}); true"); await sleep(150);
    const beforePinch = await readView();
    bounds = await phone.evaluate(`(() => { const r=document.querySelector('#sk-root canvas').getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; })()`);
    const cx=bounds.x+bounds.w/2, cy=bounds.y+bounds.h*0.3;
    await touch('touchStart',[[cx-40,cy],[cx+40,cy]]);
    await touch('touchMove',[[cx-60,cy],[cx+60,cy]]); await touch('touchEnd',[]); await sleep(150);
    const pinched=await readView();
    assert.ok(pinched.labels[1].x-pinched.labels[0].x > (beforePinch.labels[1].x-beforePinch.labels[0].x)*1.2, 'two-finger pinch actually enlarges rooms');
    await phone.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true}); await sleep(200);
    assertPreserved(pinched,await readView(),'pinch');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`),true,'viewport gestures do not change stored geometry');
    // Drive a whole floor through the native bridge, save it, and reload the persisted Sketch.
    const west = { ...structuredClone(SCAN), name: 'West bath', objects: [
      surf('wc', 0.4, 0.4, 2, 0.2, 1.5, 0, { category: 'toilet', dims: [0.4, 0.4, 0.7] }),
      surf('chair', 0.5, 0.8, 2, 0.4, 1.5, 0, { category: 'chair' }),
    ] };
    const east = { ...structuredClone(SCAN), name: 'East hall' };
    for (const surface of [...east.walls, ...east.doors, ...east.windows]) surface.t[12] += 6;
    const floor = { rooms: [west, east] };
    await phone.evaluate(`document.getElementById('sk-scan-room').click(); window.finishScan({ room: ${JSON.stringify(floor)} }); true`);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('2 rooms placed, 1 fixture')`, 'both rooms and the toilet were placed');
    await phone.evaluate("document.getElementById('sk-save').click(); true");
    await waitFor(`document.getElementById('sk-msg').textContent.startsWith('Saved.')`, 'floor was saved');
    await openSketch(persistedUrl);
    const savedFloor = await phone.evaluate(`JSON.parse(document.getElementById('sk-data').textContent).sketch`);
    const rooms = savedFloor.data.markups;
    const bath = rooms.find(row => row.appearance?.attrs?.name === 'West bath');
    const hall = rooms.find(row => row.appearance?.attrs?.name === 'East hall');
    assert.ok(bath && hall, 'both named rooms reopen');
    assert.deepEqual(bath.appearance.attrs.blocks.map(b => b.fixture), ['toilet'], 'only the fixture was saved');
    const leftEdge = row => Math.min(...row.vertices_pt.map(point => point[0]));
    assert.ok(Math.abs(leftEdge(hall) - leftEdge(bath) - 6 / 0.3048) < 0.1, 'rooms retain their measured spacing after reopen');

    // Unsupported phone retains file import and explains the device requirement.
    await openSketch(`${persistedUrl}&qa=unsupported`);
    assert.equal(await phone.evaluate(`document.getElementById('sk-scan-room').hidden`), true);
    assert.equal(await phone.evaluate("document.getElementById('sk-scan-note').checkVisibility()"), true, 'unsupported-device guidance is visible in More drawing tools');
    assert.match(await phone.evaluate('document.body.innerText'), /LiDAR.*Import scan|Import scan.*LiDAR/i);
    await openSketch(`${persistedUrl}&qa=support-error`);
    assert.equal(await phone.evaluate("document.getElementById('sk-scan-note').checkVisibility()"), true, 'support-check guidance is visible in More drawing tools');
    assert.match(await phone.evaluate('document.body.innerText'), /check.*scanning|scanning.*check/i, 'support-check failure is explained');
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await importScan();
    await waitFor(`document.getElementById('sk-msg').textContent.includes(' placed: 4 walls')`, 'mobile file import remains usable without native LiDAR');

  } finally {
    config.appUrl = appUrl;
    await phone.close();
  }
});

// Supply only XR poses and the XR drawing surface. The page, controls, placement,
// estimate mutations, browser storage and reloads all use the real application.
function installTestXR() {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function(kind, options) {
    if (kind === 'webgl' && options?.xrCompatible) return {
      makeXRCompatible: async () => {}, bindFramebuffer() {}, clearColor() {}, clear() {},
    };
    return getContext.call(this, kind, options);
  };
  window.XRWebGLLayer = class { framebuffer = null; };
  class Session extends EventTarget {
    visibilityState = 'visible';
    space = new EventTarget();
    async requestReferenceSpace(kind) { return kind === 'local' ? this.space : new EventTarget(); }
    async requestHitTestSource() { return { cancel() {} }; }
    updateRenderState() {}
    requestAnimationFrame(callback) { this.frame = callback; }
    async end() { this.dispatchEvent(new Event('end')); }
  }
  Object.defineProperty(navigator, 'xr', { value: {
    isSessionSupported: async mode => mode === 'immersive-ar' && !location.search.includes('unavailable'),
    async requestSession(mode, options) {
      if (window.denyCamera) throw new DOMException('Camera permission denied', 'NotAllowedError');
      if (mode !== 'immersive-ar' || !options.requiredFeatures.includes('hit-test') ||
          !options.requiredFeatures.includes('dom-overlay') || !options.domOverlay.root.checkVisibility()) {
        throw Error('Expected hit testing with a visible camera overlay');
      }
      return window.pixelSession = new Session();
    },
  } });
  window.pixelPose = (x,y,z, tracked = true) => {
    const matrix = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, x,y,z,1]);
    window.pixelSession.frame(performance.now(), {
      getViewerPose: () => tracked ? { transform: { position: { y:1.5 } } } : null,
      getHitTestResults: () => [{ getPose: () => ({ transform: { matrix } }) }],
    });
  };
}

test('Pixel camera places two measured rooms and recovers interrupted walls after reload', { skip: hasChrome ? false : 'Chrome unavailable', timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email:'pixel@example.com', password:'longenough123', workspaceName:'Pixel' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'pixel.example']);
  const projectId = Number(p.insertId), scope = { workspaceId, projectId, userId, role:'owner' };
  const job = await field.createJobTx(scope, { customer_name:'Pixel scan', address:'1 Test Road' });
  const makeEstimate = name => est.createEstimate(scope, { job_id:job.id, name, kind:'structure' });
  const estimate = await makeEstimate('Pixel floor');
  if (!app.server.listening) await app.listen({ port:0, host:'127.0.0.1' });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const url = id => base + '/field/estimate?project=' + projectId + '&id=' + id + '&tab=sketch&kind=floor';
  const appUrl = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width:393, height:852, mobile:true, scale:1,
    userAgent:'Mozilla/5.0 (Linux; Android 17; Pixel) AppleWebKit/537.36 Chrome/144.0.0.0 Mobile Safari/537.36',
    args:['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost;[::1]'] });
  const ev = expression => phone.evaluate(expression);
  const wait = async (expression, label) => {
    for (let i=0; i<80; i++) { if (await ev(expression)) return; await sleep(100); }
    assert.fail(label + ' / ' + await ev("document.querySelector('#px-status')?.textContent || document.title"));
  };
  const click = selector => ev('document.querySelector(' + JSON.stringify(selector) + ').click(); true');
  const review = async () => {
    await wait("document.querySelector('#px-open')?.hidden === false", 'Camera button available');
    await click('#px-open');
    await wait("document.querySelector('#px-review').open", 'Camera review open');
  };
  const start = async () => {
    await click('#px-start');
    await wait("typeof window.pixelSession?.frame === 'function' && !document.querySelector('#px-overlay').hidden", 'Camera started');
  };
  const mark = (x,y,z) => ev('pixelPose(' + [x,y,z].join(',') + '); document.querySelector("[data-ar=mark]").click(); true');
  try {
    await phone.send('Page.addScriptToEvaluateOnNewDocument', { source:'(' + installTestXR.toString() + ')()' });
    await phone.setCookies(base, { rh_session:session(userId,workspaceId), rh_project:projectId });
    await phone.open(url(estimate.id));
    await review();
    await ev('window.denyCamera = true'); await click('#px-start');
    await wait("document.querySelector('#px-review').open && document.querySelector('#px-status').textContent.includes('permission')", 'Permission can be retried');
    await ev('window.denyCamera = false');
    await start();
    for (const offset of [0,6]) {
      for (const [x,z] of [[0,0],[4,0],[4,3],[0,3]]) await mark(x+offset,0,z);
      await click('[data-ar=close]');
      if (!offset) { await mark(2,2.6,1.5); await click('[data-ar=next]'); }
    }
    await click('[data-ar=next]'); await mark(10,0,0);
    await click('[data-ar=end]');
    await wait("document.querySelectorAll('#px-rooms fieldset').length === 3", 'Room outlines available');
    await click('#px-place');
    assert.match(await ev("document.querySelector('#px-status').textContent"), /Room 3 is still unfinished/);
    await ev("window.confirm = () => true; true");
    await click('#px-rooms fieldset:last-child button:last-child');
    assert.equal(await ev("document.querySelectorAll('#px-rooms fieldset').length"), 2);
    await click('#px-place');
    assert.match(await ev("document.querySelector('#px-status').textContent"), /ceiling height.*Room 2/i);
    await ev(`(() => {
      const panels = document.querySelectorAll('#px-rooms fieldset');
      function input(node, value) { node.value = value; node.dispatchEvent(new Event('input')); }
      input(panels[0].querySelector('[type=text]'), 'West room');
      input(panels[1].querySelector('[type=text]'), 'East room');
      input(panels[1].querySelector('[type=number]'), '8');
    })()`);
    await click('#px-place');
    await wait("document.querySelector('#sk-msg').textContent.includes('2 rooms placed')", 'Placed floor');
    await click('#sk-save');
    await wait("location.search.includes('plan=')", 'Plan persisted');
    const persisted = await ev('location.href');
    await phone.open(persisted);
    const rows = await ev("JSON.parse(document.querySelector('#sk-data').textContent).sketch.data.markups");
    assert.deepEqual(rows.map(row => row.appearance.attrs.name), ['West room','East room']);
    const xmin = row => Math.min(...row.vertices_pt.map(v => v[0]));
    assert.ok(Math.abs(Math.abs(xmin(rows[1])-xmin(rows[0])) - 6/.3048) < .1, 'Measured inter-room offset survives Save');
    const areas = () => q('SELECT name, geometry FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=? ORDER BY name', [estimate.id, workspaceId]);
    const savedAreas = await areas();
    assert.equal(savedAreas.length, 2);
    for (const row of savedAreas) {
      const g = typeof row.geometry === 'string' ? JSON.parse(row.geometry) : row.geometry;
      assert.ok(Math.abs(g.floor_sf - 12/.3048**2) < 1, 'Measured area survives Save');
      assert.ok(Math.abs(g.height_ft - (row.name === 'West room' ? 2.6/.3048 : 8)) < .05);
    }

    await review(); await start();
    await mark(0,0,0); await click('[data-ar=undo]');
    await mark(0,0,0); await mark(2,0,0);
    await ev('pixelPose(4,0,4,false)');
    assert.equal(await ev("document.querySelector('[data-ar=mark]').disabled"), true);
    await ev("pixelSession.space.dispatchEvent(new Event('reset')); true");
    await wait("document.querySelector('#px-review').open && document.querySelector('#px-status').textContent.includes('Tracking restarted')", 'Interrupted scan recovered');
    await phone.open(persisted); await review();
    assert.match(await ev("document.querySelector('#px-rooms').textContent"), /2 corners.*Unfinished walls/);
    assert.equal(await ev("document.querySelector('#px-resume').hidden"), false);
    await click('#px-resume');
    await wait("typeof window.pixelSession?.frame === 'function'", 'Resumed camera');
    await mark(4,0,4); await mark(4,0,5);
    assert.match(await ev("document.querySelector('[data-ar=note]').textContent"), /distance differs/);
    await mark(4,0,4); await mark(4,0,6); await mark(2,0,6);
    await click('[data-ar=end]');
    await wait("document.querySelector('#px-review').open", 'Resumed scan reviewed');
    assert.match(await ev("document.querySelector('#px-rooms').textContent"), /3 corners.*Unfinished walls/);
    await click('#px-rooms fieldset button:last-child');
    await wait("document.querySelector('#px-status').textContent.includes('saved in Scan drafts')", 'Open walls saved to estimate');
    assert.deepEqual(await areas(), savedAreas, 'Open walls do not change measured rooms');
    await phone.open(persisted);
    const drafts = await ev("JSON.parse(document.querySelector('#sk-data').textContent).sketch.data.scan_drafts");
    assert.equal(drafts.length,1);
    assert.equal(drafts[0].scan.walls.length,2);
    assert.deepEqual(drafts[0].scan.walls[0].dims,[2,0,0]);
    assert.deepEqual(drafts[0].scan.walls[1].t.slice(12,15),[2,0,1], 'Re-aligned segment is in the original floor coordinates');
    const other = await makeEstimate('Other floor');
    await phone.open(url(other.id) + '&unavailable=1'); await review();
    assert.equal(await ev("document.querySelector('#px-start').disabled"), true);
    assert.equal(await ev("document.querySelector('#px-saved').length"), 0, 'Other estimates cannot see these scans');
    assert.match(await ev("document.querySelector('#px-support').textContent"), /Google Play Services for AR/);
  } finally { config.appUrl = appUrl; await phone.close(); }
});
