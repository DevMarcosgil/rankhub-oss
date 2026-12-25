// test/field.estimating.sketch-shapes.browser.test.js (S9 review fix), in a real headless Chrome over CDP like the tracer tests.
// Delete on a saved shape is two presses. The armed state is keyed by the shape id: arm shape X in the More shapes list, pick
// shape Y, press Delete once. Nothing may be deleted; Y is the one that is armed. Without the change listener and the keyed
// state, the first press after picking Y deleted Y with no confirm.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-shape-arm-'));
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
const room = (id, name) => ({ id, type: 'area', vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]], seg_tags: [null, null, null, null], attrs: { kind: 'room', name } });

test('Delete on a saved shape in Chrome: arm X, pick Y, press Delete once deletes nothing and arms Y', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'shape-arm@example.com', password: 'longenough123', workspaceName: 'Shape Arm' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'shape-arm.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Ada Arm', address: '1 Test Rd, Richmond KY' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Arm test', kind: 'structure' });
  // Ten named shapes: the first eight are the tray, shapes 09 and 10 are the More shapes list.
  for (let i = 1; i <= 10; i++) await est.saveShape(scope, { name: `Shape ${String(i).padStart(2, '0')}`, kind: 'floor', data: { markups: [room(`r${i}`, `Room ${i}`)], units: 'ftin', grid_ft: 0.5 } });
  const rows = await q('SELECT id, name FROM field_saved_shapes WHERE workspace_id=? AND project_id=? ORDER BY name, id', [workspaceId, projectId]);
  const X = String(rows[8].id); const Y = String(rows[9].id);
  assert.equal(rows[8].name, 'Shape 09');
  assert.equal(rows[9].name, 'Shape 10');

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base; // the page's own POST carries this Origin (checked against APP_URL)
  const phone = await launchPhone({ width: 1200, height: 900, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=sketch&kind=floor`, 1500);
    const state = `(() => {
      const sel = document.getElementById('sk-shape-more'); const del = document.getElementById('sk-shape-more-del');
      return { picked: sel && sel.value, text: del && del.textContent, options: sel ? [...sel.options].map((o) => o.value).filter(Boolean) : [], marker: window.__noReload === 1 };
    })()`;
    const before0 = await phone.evaluate(state);
    assert.ok(before0.options.includes(X) && before0.options.includes(Y), `both shapes are in the list: ${JSON.stringify(before0.options)}`);
    await phone.evaluate("window.__noReload = 1; true");

    // Arm X: pick it in the list, press Delete once.
    await phone.evaluate(`(() => { document.getElementById('sk-shape-more').value = '${X}'; document.getElementById('sk-shape-more-del').click(); return true; })()`);
    await sleep(300);
    const armedX = await phone.evaluate(state);
    assert.equal(armedX.text, 'Click again to remove', 'X is armed');

    // Pick Y. The change listener disarms X and the button reads Delete again.
    await phone.evaluate(`(() => { const sel = document.getElementById('sk-shape-more'); sel.value = '${Y}'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(200);
    const pickedY = await phone.evaluate(state);
    assert.equal(pickedY.picked, Y);
    assert.equal(pickedY.text, 'Delete', 'picking Y disarms X');

    // Press Delete once: this arms Y and deletes nothing.
    await phone.evaluate(`document.getElementById('sk-shape-more-del').click(); true`);
    await sleep(800);
    const afterPress = await phone.evaluate(state);
    assert.equal(afterPress.marker, true, 'the page did not reload, so no delete request went through');
    assert.equal(afterPress.text, 'Click again to remove', 'Y is now armed');
    assert.equal(afterPress.picked, Y);
    const still = await q('SELECT id FROM field_saved_shapes WHERE workspace_id=? AND project_id=? ORDER BY id', [workspaceId, projectId]);
    assert.equal(still.length, 10, 'nothing was deleted');
  } finally {
    config.appUrl = appUrl;
    await phone.close();
  }
});
