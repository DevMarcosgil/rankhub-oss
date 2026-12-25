// test/crm.workflow-w46.browser.test.js - GHL parity W4.6 in a real Chrome (lab): the Admin tab's sub-folder controls, the
// "Where is it used?" finder, the Date pauses panel and the Contact trace tab, at 1280 px and at 390 px with no sideways scroll.
// Flags are on for this file only. Needs MariaDB and Chrome; skips without Chrome. Invented data only; nothing is sent.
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

const FLAGS = ['workflowNestedFolders', 'workflowAssetUsage', 'workflowDatePauses', 'workflowContactHistory'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const CHROME = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('W4.6 (Chrome, owner): finder, date pauses, sub-folders and contact trace render and fit a 390 px phone', { skip: CHROME }, async () => {
  for (const k of FLAGS) config.crm[k] = true;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w46-browser@example.com', password: 'longenough123', workspaceName: 'W46 Browser Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w46.example.com']);
  const projectId = Number(p.insertId);
  const def = { trigger: { type: 'contact_tag', filters: { tag: 'vip' } }, steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'member' } }] };
  const w = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, trigger_type) VALUES (?,?,?,?,'draft',?,'contact_tag')", [workspaceId, projectId, 'Tagged flow', 'Leads', JSON.stringify(def)]);
  await q("INSERT INTO crm_workflow_folders (workspace_id, project_id, name) VALUES (?,?,'Leads')", [workspaceId, projectId]);
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,'Ana Example','ana@example.com')", [workspaceId, projectId]);
  await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step, seq) VALUES (?,?,?,1,?,'k1','manual','{}','done','s1',1)", [workspaceId, projectId, w.insertId, c.insertId]);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const cookie = { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId };
  const fit = 'document.documentElement.scrollWidth <= window.innerWidth + 1';
  try {
    for (const width of [1280, 390]) {
      const phone = await launchPhone({ width, height: 900, mobile: width < 500, scale: width < 500 ? 2 : 1 });
      try {
        await phone.setCookies(base, cookie);
        await phone.open(`${base}/crm/workflows?project=${projectId}&tab=admin&asset_kind=tag&asset_value=vip`);
        await wait(800);
        const text = await phone.evaluate('document.body.innerText');
        assert.match(text, /Where is it used\?/, `finder at ${width}px`);
        assert.match(text, /1 workflow use vip/, `finder result at ${width}px`);
        assert.match(text, /Tagged flow/);
        assert.match(text, /Date pauses/);
        assert.match(text, /Inside folder/);
        assert.equal(await phone.evaluate(fit), true, `no sideways scroll on the admin tab at ${width}px`);
        await phone.open(`${base}/crm/workflows?project=${projectId}&tab=contact&contact_id=${c.insertId}`);
        await wait(800);
        const trace = await phone.evaluate('document.body.innerText');
        assert.match(trace, /Ana Example/);
        assert.match(trace, /Tagged flow/);
        assert.equal(await phone.evaluate(fit), true, `no sideways scroll on the contact trace at ${width}px`);
      } finally { await phone.close(); }
    }
  } finally { config.appUrl = was; await app.close(); }
});
