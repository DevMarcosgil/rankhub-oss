// test/crm.reputation-overview-wizard.browser.test.js: GHL-355 and GHL-342 in a real Chrome, desktop and 390 px. With
// CRM_REPUTATION_OVERVIEW and CRM_REVIEW_WIZARD on, the Overview date range and the Setup tab render and neither page
// scrolls sideways. Needs MariaDB and Chrome; skips without Chrome. Fixture data (example.com) only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
let saved;
before(() => { assert.ok(ok, 'test database must be available'); saved = { ov: config.crm.reputationOverviewW73, wz: config.crm.reviewWizard }; config.crm.reputationOverviewW73 = true; config.crm.reviewWizard = true; });
after(async () => { config.crm.reputationOverviewW73 = saved.ov; config.crm.reviewWizard = saved.wz; await closePool(); });
beforeEach(resetTables);

async function boot({ width, mobile }) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w73rep-${width}@example.com`, password: 'longenough123', workspaceName: 'W73 Rep' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w73rep.example.com']);
  const projectId = Number(p.insertId);
  await q("INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at) VALUES (?,?,'manual','ext-1','Pat Example',4,'Fixture text.',CURDATE())", [workspaceId, projectId]);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  return { base, phone, projectId, done: async () => { await phone.close(); await app.close(); } };
}
const overflow = (t) => t.phone.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');

for (const width of [1280, 390]) {
  test(`${width} px: the overview date range and the Setup tab render, and neither page scrolls sideways`, { skip }, async () => {
    const t = await boot({ width, mobile: width < 500 });
    try {
      await t.phone.open(`${t.base}/crm/reputation?project=${t.projectId}&tab=overview`);
      const text = await t.phone.evaluate('document.body.textContent');
      assert.match(text, /Sentiment/);
      assert.match(text, /Latest reviews/);
      assert.equal(await t.phone.evaluate('!!document.querySelector(\'form.crm-review-range input[name="from"]\')'), true, 'date range shown');
      assert.ok((await overflow(t)) <= 0, `overview sideways scroll at ${width}px: ${await overflow(t)}`);

      await t.phone.open(`${t.base}/crm/reputation?project=${t.projectId}&tab=setup`);
      const setup = await t.phone.evaluate('document.body.textContent');
      assert.match(setup, /Guided setup/);
      assert.match(setup, /Send the first review request/);
      assert.ok((await overflow(t)) <= 0, `setup sideways scroll at ${width}px: ${await overflow(t)}`);
    } finally { await t.done(); }
  });
}
