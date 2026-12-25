// GHL parity W8.5 in a real Chrome: an owner sets a per-affiliate rate and moves a customer on the Affiliate Manager page at 390 px
// (no sideways scroll), then saves payout settings on the desktop layout. The flag CRM_AFFILIATE_W85_ENABLED is switched on for
// the test only. Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome. Example data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const aff = await import('../src/crm/affiliates.js');
const store = await import('../src/crm/store.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const flagWas = config.crm.affiliateW85;
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.affiliateW85 = flagWas; await closePool(); });
beforeEach(async () => { config.crm.affiliateW85 = true; await resetTables(); });

const CHROME = fs.existsSync(DEFAULT_CHROME);
const skip = CHROME ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed() {
  const email = 'browser-w85@example.com';
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: 'Browser W85 Co' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'browser-w85.example.com'])).insertId);
  const scope = { workspaceId, projectId, userId };
  await aff.saveCampaign(scope, { name: 'Referral 10', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0' });
  const c1 = (await q("SELECT id FROM crm_aff_campaigns WHERE name='Referral 10' AND project_id=?", [projectId]))[0].id;
  await aff.saveCampaign(scope, { name: 'Partner 15', event: 'sale', commission_kind: 'percent', percent: '15', net_days: '0' });
  const c2 = (await q("SELECT id FROM crm_aff_campaigns WHERE name='Partner 15' AND project_id=?", [projectId]))[0].id;
  const added = await aff.addAffiliate(scope, { name: 'Ann Affiliate', email: 'ann-browser-w85@example.com', campaign_id: c1 });
  const bo = await aff.addAffiliate(scope, { name: 'Bo Affiliate', email: 'bo-browser-w85@example.com', campaign_id: c1 });
  const cust = await store.tx((db) => store.createContact(db, scope, { name: 'Cora Customer', email: 'cora-browser-w85@example.com' }));
  await aff.recordLead(scope, { affiliate_id: added.id, contact_id: cust.id });
  return { workspaceId, userId, projectId, scope, c1: Number(c1), c2: Number(c2), ann: added.id, bo: bo.id, cust: Number(cust.id) };
}

async function withApp(fn) {
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  try { await fn(base); } finally { config.appUrl = was; await app.close(); }
}

test('W8.5 (Chrome, 390 px): set a per-affiliate rate and move a referred customer; no sideways scroll', { skip }, async () => {
  const s = await seed();
  await withApp(async (base) => {
    const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const url = `${base}/crm/affiliates?project=${s.projectId}&tab=affiliates&affiliate=${s.ann}`;
      const m = await phone.open(url);
      assert.equal(m.overflow, false, `no sideways scroll at 390 px: ${JSON.stringify(m.offenders)}`);
      const has = await phone.evaluate(`!!document.querySelector('[data-aff-rate="${s.c1}"] form')`);
      assert.equal(has, true, 'the rate form for the campaign is on the page');
      await phone.evaluate(`(() => { const f = document.querySelector('[data-aff-rate="${s.c1}"] form'); f.querySelector('select[name=rate_kind]').value = 'percent'; f.querySelector('input[name=percent]').value = '20'; f.querySelector('button[type=submit]').click(); return true; })()`);
      await sleep(1500);
      assert.match(await phone.evaluate(`document.querySelector('.flash')?.textContent || ''`), /Saved\./);
      assert.equal(Number((await one('SELECT rate_percent_bp FROM crm_aff_enrollments WHERE affiliate_id=? AND campaign_id=?', [s.ann, s.c1])).rate_percent_bp), 2000);
      await phone.open(url);
      await phone.evaluate(`(() => { const f = document.querySelector('form[data-aff-move-referral]'); f.querySelector('select[name=contact_id]').value = '${s.cust}'; f.querySelector('select[name=affiliate_id]').value = '${s.bo}'; f.querySelector('button[type=submit]').click(); return true; })()`);
      await sleep(1500);
      assert.match(await phone.evaluate(`document.querySelector('.flash')?.textContent || ''`), /Saved\./);
      assert.equal(Number((await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [s.cust])).affiliate_id), s.bo);
      const after = await phone.open(`${base}/crm/affiliates?project=${s.projectId}&tab=affiliates&affiliate=${s.bo}`);
      assert.equal(after.overflow, false, 'no sideways scroll after the move');
    } finally { await phone.close(); }
  });
});

test('W8.5 (Chrome, desktop): payout settings save and the payout methods follow them', { skip }, async () => {
  const s = await seed();
  await withApp(async (base) => {
    const phone = await launchPhone({ width: 1280, height: 900, mobile: false, scale: 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const m = await phone.open(`${base}/crm/affiliates?project=${s.projectId}&tab=settings`);
      assert.equal(m.overflow, false, 'no sideways scroll on the desktop layout');
      assert.equal(await phone.evaluate(`!!document.querySelector('[data-aff-settings]')`), true);
      await phone.evaluate(`(() => { const f = document.querySelector('[data-aff-settings] form'); for (const cb of f.querySelectorAll('input[name=payout_methods]')) cb.checked = ['check', 'zelle'].includes(cb.value); f.querySelector('input[name=require_payout_note]').checked = true; f.querySelector('button[type=submit]').click(); return true; })()`);
      await sleep(1500);
      assert.match(await phone.evaluate(`document.querySelector('.flash')?.textContent || ''`), /Saved\./);
      assert.deepEqual([(await aff.getSettings(s.scope)).payout_methods, (await aff.getSettings(s.scope)).require_payout_note], ['check,zelle', 1]);
      await phone.open(`${base}/crm/affiliates?project=${s.projectId}&tab=affiliates&affiliate=${s.ann}`);
      assert.equal(await phone.evaluate(`[...document.querySelectorAll('select[name=method] option')].map((o) => o.value).join(',')`), '', 'no approved commission yet, so no payout form is shown');
    } finally { await phone.close(); }
  });
});
