// test/i18n.browser.test.js — W1.7 D-A1-101 in a real Chrome: choose Spanish on the Language page, save, and the CRM shell and page head are
// Spanish; desktop and 390 px wide with no sideways scroll. Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome.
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

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const [label, width, mobile] of [['desktop', 1280, false], ['390 px', 390, true]]) {
  test(`Language (Chrome, ${label}): picking Spanish and saving translates the shell and the Contacts head, no sideways scroll`, { skip }, async () => {
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'lang@example.com', password: 'longenough123', workspaceName: 'Lang Co' });
    const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'lang-browser.example.com']);
    const projectId = Number(p.insertId);
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
      const m = await phone.open(`${base}/settings/language`);
      assert.equal(m.overflow, false, `no sideways scroll at ${width}px: ${JSON.stringify(m.offenders)}`);
      await phone.evaluate(`(() => { const f = document.querySelector('[data-language-me]'); f.querySelector('select').value = 'es'; f.querySelector('button[type=submit]').click(); return true; })()`);
      await sleep(1500);
      const saved = await phone.evaluate(`document.documentElement.lang + '|' + document.querySelector('h1').textContent.trim()`);
      assert.equal(saved, 'es|Idioma');
      const crm = await phone.open(`${base}/crm/contacts?project=${projectId}`);
      assert.equal(crm.overflow, false, `Contacts page, no sideways scroll at ${width}px: ${JSON.stringify(crm.offenders)}`);
      const text = await phone.evaluate('document.body.innerText');
      assert.match(text, /Contactos/);
      assert.equal(await phone.evaluate('document.documentElement.lang'), 'es');
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });
}
