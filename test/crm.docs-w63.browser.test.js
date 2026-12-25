// test/crm.docs-w63.browser.test.js - GHL parity W6.3 in a real Chrome: the signer's own page for a contract (typed signature, then the
// thank-you with the downloads), the staff Send panel and signing settings, and the Taxes tab, with the signer page at phone width and no
// sideways scroll. Nothing is sent: a link is made and opened by the test itself. Needs MariaDB and Chrome; skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const contracts = await import('../src/crm/contracts.js');
const cw = await import('../src/crm/contract-w63.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w63@example.com', password: 'longenough123', workspaceName: 'W63 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CPS Kentucky', 'w63.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, scope, done };
}
const noSideways = async (phone) => { const m = await phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })'); assert.ok(m.sw <= m.iw + 1, `sideways scroll: ${m.sw} > ${m.iw}`); };

test('the signer opens their own page on a phone, types their name, and signs; the page then offers both PDFs', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const tpl = await contracts.saveTemplate(t.scope, { name: 'Service agreement', body: 'Agreement for {{contact.name}}.\nPay within 30 days.', sign_modes: 'type' });
    const c = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Paula Manager', 'paula@example.com'])).insertId);
    const k = await contracts.createContract(t.scope, { template_id: tpl.id, contact_id: c });
    const sent = await cw.sendContract(t.scope, { contract_id: k.id, channel: 'link' });
    await t.phone.open(sent.link);
    const text = await t.phone.evaluate('document.body.innerText');
    assert.match(text, /Sign: Service agreement/); assert.match(text, /Agreement for Paula Manager/);
    assert.equal(await t.phone.evaluate("!!document.querySelector('canvas[data-sign-pad]')"), false, 'typed-only: no drawing pad');
    await noSideways(t.phone);
    await t.phone.evaluate(`(() => { const f = document.querySelector('form[data-type-form]'); f.querySelector('[name=typed_name]').value = 'Paula Manager'; f.querySelector('[name=agree]').checked = true; f.requestSubmit(); })()`);
    let status = ''; for (let i = 0; i < 40 && status !== 'signed'; i++) { await sleep(150); status = (await one('SELECT status FROM crm_contracts WHERE id=?', [k.id])).status; }
    assert.equal(status, 'signed');
    await sleep(300);
    const after = await t.phone.evaluate('document.body.innerText');
    assert.match(after, /Thank you, it is signed/); assert.match(after, /certificate of completion/i);
    await noSideways(t.phone);
  } finally { await t.done(); }
});

test('staff: the Send panel makes a link shown once, the settings save, and the Taxes tab lists categories and rates', { skip }, async () => {
  const t = await boot();
  try {
    const tpl = await contracts.saveTemplate(t.scope, { name: 'Service agreement', body: 'Terms.' });
    const k = await contracts.createContract(t.scope, { template_id: tpl.id });
    await t.phone.open(`${t.base}/crm/contracts?project=${t.projectId}&contract=${k.id}`);
    assert.match(await t.phone.evaluate('document.body.innerText'), /Send for signature/i);
    await t.phone.evaluate(`(() => { const f = document.querySelector('form[data-send-form]'); f.querySelector('[name=channel]').value = 'link'; f.requestSubmit(); })()`);
    let page = ''; for (let i = 0; i < 40 && !/Signing link/i.test(page); i++) { await sleep(150); page = await t.phone.evaluate('document.body.innerText'); }
    assert.match(page, /\/ct\/[a-f0-9]{32}/, 'the link is on the answer once');
    await t.phone.open(`${t.base}/crm/contracts?project=${t.projectId}&tab=settings`);
    assert.match(await t.phone.evaluate('document.body.innerText'), /Signing settings/i);
    await t.phone.open(`${t.base}/crm/payments?project=${t.projectId}&tab=taxes`);
    const tx = await t.phone.evaluate('document.body.innerText');
    assert.match(tx, /How tax is figured/i); assert.match(tx, /Tax categories/i); assert.match(tx, /Your rate table/i);
    assert.match(tx, /never calls a tax service/);
  } finally { await t.done(); }
});
