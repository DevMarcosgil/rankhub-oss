// test/journey.phone.test.js: the journey screens at 390x844: no sideways scroll, every visible control at least 24x24.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(resetTables);
const SMALL = "(() => [...document.querySelectorAll('main a, main button, main select, main summary, main input:not([type=hidden])')].filter(e => e.checkVisibility()).map(e => { const r = e.getBoundingClientRect(); return { t: (e.textContent || e.name || e.tagName).trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height) }; }).filter(x => x.w < 24 || x.h < 24))()";

test('390px: Today, the journey board and the Field board fit and keep 24px taps', { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p@example.com', password: 'longenough123', workspaceName: 'Phone Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'acmeroofing.example']);
  const s = { workspaceId, projectId: p.insertId, userId };
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'A Very Long Customer Name For Wrapping Purposes', phone: '859-555-0101' });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages[0].id, title: 'Roof leak over the back porch and the garage', amount_cents: 50000 });
  await field.createJobTx(s, { customer_name: 'Job Person', status: 'Scheduled', address: '12 Main St, Richmond KY', date_build_start: field.businessDay().date });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: p.insertId });
    for (const url of [`/crm?project=${p.insertId}`, `/crm/opportunities?project=${p.insertId}`, `/crm/opportunities?project=${p.insertId}&side=all`, `/field/board?project=${p.insertId}`]) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: sideways scroll (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.deepEqual(await phone.evaluate(SMALL), [], `${url}: controls under 24x24`);
    }
  } finally { await phone.close(); }
});
