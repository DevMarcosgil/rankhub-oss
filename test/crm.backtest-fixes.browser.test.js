// test/crm.backtest-fixes.browser.test.js — OB06 in a real Chrome: a record type that already has a field still offers
// "Add a field to ...", and a second and a third field survive a reload. The CRM drawer script (public/app.js) used to hide
// that panel for a type whose name matched a header button ("+ Add equipment"). Needs MariaDB and Chrome (CHROME env or the
// usual install); skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const obj = await import('../src/crm/custom-objects.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const PANEL = `(() => { const d = [...document.querySelectorAll('details')].find((x) => /^\\s*Add a field to/.test((x.querySelector('summary') || {}).textContent || ''));
  if (!d) return { found: false }; const s = d.querySelector('summary'); const r = s.getBoundingClientRect();
  return { found: true, summaryVisible: s.checkVisibility() && r.width > 0 && r.height > 0, open: d.open, cls: d.className }; })()`;
const OPEN = `(() => { const d = [...document.querySelectorAll('details')].find((x) => /^\\s*Add a field to/.test((x.querySelector('summary') || {}).textContent || '')); d.querySelector('summary').click(); return d.open; })()`;
const rows = `(() => [...document.querySelectorAll('table.data tbody tr td:first-child')].map((t) => t.textContent.trim()))()`;
const fill = (label) => `(() => { const d = [...document.querySelectorAll('details')].find((x) => /^\\s*Add a field to/.test((x.querySelector('summary') || {}).textContent || '')); const f = d.querySelector('form'); f.querySelector('[name=label]').value = ${JSON.stringify(label)}; f.requestSubmit(); return true; })()`;

for (const [singular, plural] of [['Equipment', 'Equipment'], ['Gadget btscy45', 'Gadgets btscy45'], ['Property', 'Properties'], ['Field', 'Fields']]) {
  test(`OB06 (Chrome): "${plural}" with one field still offers Add a field; a 2nd and 3rd field persist after reload`, { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'ob06@example.com', password: 'longenough123', workspaceName: 'OB06 Co' });
    const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'ob06.example.com']);
    const projectId = Number(p.insertId); const s = { workspaceId, projectId, userId };
    const type = await obj.createType(s, { singular, plural, name_label: 'Name' });
    await obj.addTypeField(s, { type_id: type.id, label: 'Serial', field_type: 'text' });
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base; // the browser sends Origin: this server
    const phone = await launchPhone({ width: 1280, height: 900, mobile: false, scale: 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
      const url = `${base}/crm/objects?project=${projectId}&type=${type.object_key}&tab=fields`;
      await phone.open(url);
      let panel = await phone.evaluate(PANEL);
      assert.equal(panel.found, true, 'the Add a field panel is on the page');
      assert.equal(panel.summaryVisible, true, `the Add a field button must be visible (class "${panel.cls}")`);
      for (const [i, label] of ['Color', 'Weight'].entries()) {
        assert.equal(await phone.evaluate(OPEN), true, 'clicking Add a field opens the form');
        await phone.evaluate(fill(label));
        await new Promise((r) => setTimeout(r, 1500));
        await phone.open(url); // reload
        const names = await phone.evaluate(rows);
        assert.equal(names.length, 2 + i, `after adding ${label}: ${JSON.stringify(names)}`);
        assert.ok(names.includes(label));
        panel = await phone.evaluate(PANEL);
        assert.equal(panel.summaryVisible, true, `still offered after field ${2 + i}`);
      }
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });
}
