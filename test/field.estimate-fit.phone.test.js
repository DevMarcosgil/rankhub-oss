// test/field.estimate-fit.phone.test.js (2026-11-23) - the Estimate and Totals tabs of an estimate fit a Pixel 11 Pro screen
// (427 CSS px wide, the Pixel 10 Pro size until a Pixel 11 Pro profile exists). Mobile Chrome zooms a page out when anything is
// wider than the screen, so the check is innerWidth and scrollWidth against 427. Wide layout tables scroll inside their section.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-est-fit-'));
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
const hasChrome = fs.existsSync(DEFAULT_CHROME);
if (process.env.CI && !hasChrome) throw new Error(`CI must run this phone test: Chrome not found at ${DEFAULT_CHROME} (set CHROME)`);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

test('phone: the Estimate and Totals tabs are no wider than a 427 px screen', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 120000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'est-fit@example.com', password: 'longenough123', workspaceName: 'Fit Roofing' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'est-fit.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Pat Phone', address: '1 Test Rd, Richmond KY 40475' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Roof replacement', kind: 'structure' });
  let r = await est.readEstimate(scope, e.id);
  await est.saveArea(scope, { id: e.id, revision: r.estimate.revision, area: JSON.stringify({ kind: 'room', name: 'Master Bedroom', geometry: { length_ft: 14, width_ft: 12, height_ft: 8 } }) });
  r = await est.readEstimate(scope, e.id);
  await est.saveItems(scope, { id: e.id, revision: r.estimate.revision, items: JSON.stringify([
    { area_id: r.areas[0].id, kind: 'item', description: 'Laminated - comp. shingle rfg. - w/ felt', action: 'replace', unit: 'SQ', quantity: 30.4, unit_material_cents: 100, unit_labor_cents: 100 },
  ]) });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 427, height: 876, mobile: true, scale: 3 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
    for (const tab of ['estimate', 'totals']) {
      await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=${tab}`, 1200);
      const m = JSON.parse(await phone.evaluate('JSON.stringify({ inner: innerWidth, scroll: document.documentElement.scrollWidth })'));
      assert.ok(m.inner <= 427, `${tab}: page was zoomed out to ${m.inner} px`);
      assert.ok(m.scroll <= 427, `${tab}: page is ${m.scroll} px wide`);
    }
  } finally {
    await phone.close();
  }
});
