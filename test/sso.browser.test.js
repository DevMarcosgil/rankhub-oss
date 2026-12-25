// test/sso.browser.test.js — W1.7 D-A1-125 / D-A1-126 in a real Chrome: the sign-in page shows "Sign in with Google" and the single sign-on
// form only while they are on; clicking them goes to the (stand-in) provider and back, and the person lands signed in. Desktop and 390 px
// wide with no sideways scroll. Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';
import { idp, startIdp, stopIdp } from './sso.idp.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;

before(async () => { assert.ok(ok, 'test database must be available'); await startIdp(); });
after(async () => { await stopIdp(); await closePool(); });
beforeEach(resetTables);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@acme-sso.example', password: 'longenough123', workspaceName: 'SSO Co' });
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=?', [userId]);
  await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'pat@acme-sso.example', 'Pat Person', hashPassword('longenough123'), 'member']);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = { appUrl: config.appUrl, sso: { ...config.sso }, google: { ...config.google } };
  config.appUrl = base; config.sso.allowLocal = idp.base; (await import('../src/sso.js')).resetDispatcher();
  config.sso.googleEnabled = true; config.sso.oidcEnabled = true; config.sso.googleIssuer = idp.base;
  config.google.clientId = idp.clientId; config.google.clientSecret = idp.secret;
  await q("INSERT INTO sso_providers (workspace_id, label, issuer, client_id, client_secret_sealed, email_domains, enabled) VALUES (?,?,?,?,?,?,1)",
    [workspaceId, 'Acme', idp.base, idp.clientId, JSON.stringify((await import('../src/vault.js')).seal(idp.secret, `sso:${workspaceId}`)), 'acme-sso.example']);
  idp.claims = { email: 'pat@acme-sso.example', email_verified: true };
  return { app, base, restore: () => { config.appUrl = was.appUrl; Object.assign(config.sso, was.sso); Object.assign(config.google, was.google); } };
}
const OFFERS = `(() => ({ google: !!document.querySelector('[data-sso-google]'), form: !!document.querySelector('[data-sso-form]'), pw: !!document.querySelector('input[type=password]') }))()`;
const CLICK_GOOGLE = `(() => { document.querySelector('[data-sso-google]').click(); return true; })()`;
const SUBMIT_SSO = `(() => { const f = document.querySelector('[data-sso-form]'); f.querySelector('input[name=email]').value = 'pat@acme-sso.example'; f.querySelector('button[type=submit]').click(); return true; })()`;
const WHERE = `location.pathname`;

for (const [label, width, mobile] of [['desktop', 1280, false], ['390 px', 390, true]]) {
  test(`SSO (Chrome, ${label}): both buttons are offered, no sideways scroll, and each one signs a person in`, { skip }, async () => {
    const { app, base, restore } = await setup();
    const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
    try {
      const m = await phone.open(`${base}/login`);
      assert.equal(m.overflow, false, `no sideways scroll at ${width}px: ${JSON.stringify(m.offenders)}`);
      assert.deepEqual(await phone.evaluate(OFFERS), { google: true, form: true, pw: true });
      await phone.evaluate(CLICK_GOOGLE); await sleep(2500);
      assert.notEqual(await phone.evaluate(WHERE), '/login', 'left the sign-in page, signed in');
      assert.ok(!(await phone.evaluate(`document.body.innerText`)).includes('no login for that email'), 'no refusal');
      // a fresh browser state for the second path
      await phone.send('Network.clearBrowserCookies');
      await phone.open(`${base}/login`);
      await phone.evaluate(SUBMIT_SSO); await sleep(2500);
      assert.notEqual(await phone.evaluate(WHERE), '/login', 'single sign-on signed in');
      assert.equal((await q("SELECT COUNT(*) AS n FROM crm_activity WHERE action='sso.login'"))[0].n, 2);
    } finally { restore(); await phone.close(); await app.close(); }
  });
}

test('SSO (Chrome): with the flags off the sign-in page shows only the password form', { skip }, async () => {
  const { app, base, restore } = await setup();
  config.sso.googleEnabled = false; config.sso.oidcEnabled = false;
  const phone = await launchPhone({ width: 1280, height: 900, mobile: false, scale: 1 });
  try {
    await phone.open(`${base}/login`);
    assert.deepEqual(await phone.evaluate(OFFERS), { google: false, form: false, pw: true });
  } finally { restore(); await phone.close(); await app.close(); }
});
