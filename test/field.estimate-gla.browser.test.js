// test/field.estimate-gla.browser.test.js (square footage report, 2026-11-14) in a real headless Chrome over CDP.
// The estimate page shows GLA from the floor plan (garage left out by its name); unticking a room and saving changes the number; the
// Square footage report link serves a PDF. A copy goes to RANKHUB_GLA_OUT when that is set.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-gla-ui-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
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
const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
function jpeg(color) { const c = createCanvas(320, 240); const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 320, 240); g.fillStyle = '#fff'; g.font = '28px sans-serif'; g.fillText(color, 20, 130); return c.toBuffer('image/jpeg'); }

test('Square footage panel: defaults, a saved change, and the report PDF', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'gla-ui@example.com', password: 'longenough123', workspaceName: 'GLA UI' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'gla-ui.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Lee Listing', address: '9 Test Rd, Lexington KY' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Listing measure', kind: 'structure' });
  let r = await est.readEstimate(scope, e.id);
  const room = (id, name, v) => ({ id, type: 'area', vertices_pt: v, appearance: { closed: true, seg_tags: v.map(() => null), attrs: { kind: 'room', name, ceiling_ft: 8 } } });
  await est.saveSketch(scope, { id: e.id, revision: r.estimate.revision, kind: 'floor', data: { markups: [
    room('a', 'Living Room', rect(0, 0, 20, 15)), room('b', 'Kitchen', rect(20, 0, 10, 12)), room('c', 'Office', rect(20, 12, 10, 3)), room('d', 'Garage', rect(30, 0, 22, 20)),
  ], units: 'ftin', grid_ft: 0.5 } });
  r = await est.readEstimate(scope, e.id);
  const office = r.areas.find((a) => a.name === 'Office');

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 1 });
  const glaText = `(document.querySelector('#gla')?.textContent || '').replace(/\\s+/g, ' ')`;
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
    await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=estimate`, 1500);
    const panel = await phone.evaluate("(() => { const r = document.querySelector('[data-gla-wall-control]').getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; })()");
    assert.ok(panel.width > 0 && panel.left >= 0 && panel.right <= 391, 'the headline fits the phone');
    assert.match(await phone.evaluate(glaText), /Inside the walls: 450 sq ft/, 'living 300 + kitchen 120 + office 30; garage 440 left out');
    assert.match(await phone.evaluate(glaText), /non-living 440 sq ft/);
    await phone.evaluate(`(() => { const f = document.querySelector('#gla form'); f.querySelector('input[name="living_${office.id}"]').checked = false; f.querySelector('button[type=submit]').click(); return true; })()`);
    await sleep(1500);
    assert.match(await phone.evaluate(glaText), /Inside the walls: 420 sq ft/, 'office unticked and saved');
    assert.equal(await phone.evaluate("document.querySelector('[name=exterior_wall_in]').value"), '');
    await phone.evaluate("document.querySelector('[name=exterior_wall_in]').value = '6'; document.querySelector('#gla button[type=submit]').click()");
    await sleep(1500);
    assert.match(await phone.evaluate(glaText), /Outside the walls \(6" wall\): 466 sq ft/);
    assert.equal(await phone.evaluate("document.querySelector('[name=exterior_wall_in]').value"), '6');
    const href = await phone.evaluate(`[...document.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Square footage report')?.getAttribute('href') || ''`);
    assert.match(href, new RegExp(`/field/estimate/${e.id}/gla\\.pdf`));
    const got = await phone.evaluate(`fetch(${JSON.stringify(href)}, { credentials: 'same-origin' }).then(async (res) => ({ status: res.status, type: res.headers.get('content-type'), b64: btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer()))) }))`);
    assert.equal(got.status, 200); assert.equal(got.type, 'application/pdf');
    const pdf = Buffer.from(got.b64, 'base64');
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    if (process.env.RANKHUB_GLA_OUT) fs.writeFileSync(process.env.RANKHUB_GLA_OUT, pdf);
  } finally {
    config.appUrl = appUrl;
    await phone.close();
  }
});
