import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';
import { DEFAULT_CHROME, launchPhone } from '../scripts/lib/cdp-phone.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('on a phone, fence vertices remain draggable while imagery loads and after saving', { skip: !fs.existsSync(DEFAULT_CHROME) && 'Chrome is required' }, async t => {
  assert.ok(await dbAvailable());
  const { q, closePool } = await import('../src/db.js');
  t.after(closePool);
  await resetTables();
  const { buildApp } = await import('../src/app.js');
  const { config } = await import('../src/config.js');
  const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
  const { createJobTx } = await import('../src/field/store.js');
  const { measureRouteDeps } = await import('../src/routes/measure.js');
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'phone-fence@example.com', password: 'longenough123', workspaceName: 'Fence test', plan: 'pro' });
  const projectId = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Fence','fence.example')", [workspaceId])).insertId;
  const job = await createJobTx({ workspaceId, projectId, userId }, { customer_name: 'Fence fixture' });
  await q('UPDATE field_jobs SET lat=37.746,lng=-84.291 WHERE id=?', [job.id]);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-fence-test-'));
  const original = { ...measureRouteDeps }, previousUrl = config.appUrl;
  let releaseTiles, requests = 0;
  const heldTiles = new Promise(resolve => { releaseTiles = resolve; });
  measureRouteDeps.dir = () => directory;
  measureRouteDeps.fetch = async () => { requests++; await heldTiles; return new Response('', { status: 404 }); };
  const app = await buildApp({ logger: false });
  let phone;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    config.appUrl = 'http://127.0.0.1:' + app.server.address().port;
    phone = await launchPhone({ width: 390, height: 844, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
    await phone.setCookies(config.appUrl, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now()+3600000 }), rh_project: projectId });
    const url = config.appUrl + '/field/measure?mode=fence&project=' + projectId + '&job=' + job.id;
    await phone.open(url, 150);
    async function waitUntil(expr) {
      for (let i = 0; i < 100; i++) { if (await phone.evaluate(expr)) return; await sleep(100); }
      assert.fail('Timed out waiting for ' + expr);
    }
    const textOf = id => phone.evaluate('document.getElementById(' + JSON.stringify(id) + ').textContent');
    const center = selector => phone.evaluate('(()=>{ const r = document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()');
    const touch = (type,x,y) => phone.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    async function tap(x,y) { await touch('touchStart',x,y); await touch('touchEnd'); await sleep(100); }
    await waitUntil("document.querySelector('#fence-map canvas')");
    await phone.evaluate("document.getElementById('fence-map').scrollIntoView({block:'center'})");
    await sleep(200);
    const map = await center('#fence-map');
    await tap(map.x-65,map.y);
    await tap(map.x+45,map.y);
    await waitUntil("parseFloat(document.getElementById('fence-total').textContent)>0");
    const first = await textOf('fence-total');
    const vertex = '[aria-label="Run 1, point 2"]';
    const pin = await center(vertex);
    await phone.evaluate('window.originalFencePin=document.querySelector(' + JSON.stringify(vertex) + ')');
    await touch('touchStart',pin.x,pin.y);
    await touch('touchMove',pin.x+12,pin.y-10);
    assert.ok(requests > 0, 'the fixture is holding the imagery response');
    releaseTiles();
    await waitUntil("document.getElementById('fence-imagery-status') ? !document.getElementById('fence-imagery-status').hidden : document.getElementById('fence-status').textContent.includes('Map imagery is unavailable')");
    await sleep(400);
    assert.equal(await phone.evaluate('window.originalFencePin.isConnected'),true,'layer readiness must not detach the vertex under the finger');
    await touch('touchMove',pin.x+49,pin.y-28);
    await touch('touchEnd');
    await waitUntil('document.getElementById("fence-total").textContent !== ' + JSON.stringify(first));
    await phone.evaluate("document.getElementById('fence-save').click()");
    await waitUntil("document.getElementById('fence-status').textContent === 'Fence drawing saved.'");
    const saved = await textOf('fence-total');
    await phone.open(url,300);
    await waitUntil("document.querySelector('[aria-label=\"Run 1, point 2\"]')");
    assert.equal(await textOf('fence-total'),saved);
    await phone.evaluate("document.getElementById('fence-map').scrollIntoView({block:'center'})");
    await sleep(200);
    const again = await center(vertex);
    await touch('touchStart',again.x,again.y);
    await touch('touchMove',again.x-12,again.y+8);
    await touch('touchMove',again.x-27,again.y+19);
    await touch('touchEnd');
    await waitUntil('document.getElementById("fence-total").textContent !== ' + JSON.stringify(saved));
  } finally {
    releaseTiles();
    await phone?.close();
    await app.close();
    Object.assign(measureRouteDeps, original);
    config.appUrl = previousUrl;
    fs.rmSync(directory, { force: true, recursive: true });
  }
});
