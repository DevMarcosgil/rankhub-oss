// test/r13-crm.phone.test.js — r13 CRM track (2026-10-06): every page this track touches works on a phone. A real
// 390x844 render in headless Chrome (skipped when Chrome is not installed): no sideways scroll on Campaigns (block editor
// and previews open), Email templates, Contacts (timeline and the Restore tab), Workflows, Manual Actions, Audit Log and
// Contracts; the bottom tabs stay; at desktop width the rail is back and no phone piece shows.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const contracts = await import('../src/crm/contracts.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const hasChrome = fs.existsSync(DEFAULT_CHROME);
test('390px: no sideways scroll on campaigns, templates, contacts, workflows, manual actions, audit log, contracts; desktop unchanged', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'phone@example.com', password: 'longenough123', workspaceName: 'WS phone' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-phone.example']);
  const P = p.insertId; const scope = { workspaceId, projectId: P, userId };
  const sess = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const b = createBrowser(app, { cookie: `rh_session=${sess}` });
  const post = async (path, payload) => { const r = await b.post(`${path}?format=json&project=${P}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const c = await post('/crm/contacts', { action: 'create', name: 'Patricia Averylongname-Hyphenated', email: 'patricia.averylongname@example.com', company: 'A Company With A Rather Long Name LLC' });
  await post('/crm/contacts', { action: 'add-note', contact_id: c.id, body: 'A long note '.repeat(30) });
  const gone = await post('/crm/contacts', { action: 'create', name: 'Deleted Person', email: 'gone@example.com' });
  await post('/crm/contacts', { action: 'delete-contact', contact_id: gone.id, confirm: '1' });
  const k = await post('/crm/campaigns', { action: 'save-campaign', name: 'October newsletter for Acme Property Group', subject: 'Market update', channel: 'email' });
  await post('/crm/campaigns', { action: 'add-block', campaign_id: k.id, block_type: 'button', label: 'See every new listing this week', url: 'https://example.com/a/very/long/path/that/keeps/going/and/going?with=query&and=more' });
  await post('/crm/campaigns', { action: 'add-block', campaign_id: k.id, block_type: 'image', src: 'https://example.com/banner.png', alt: 'Banner' });
  const tpl = await post('/crm/campaigns', { action: 'save-email-template', from_campaign_id: k.id, name: 'Monthly market', subject: 'Market', category: 'Newsletter' });
  const w = await post('/crm/workflows', { action: 'create-workflow', name: 'Call new leads' });
  await q("INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, kind, assignee_id, script, due_at) VALUES (?,?,?,'call',?,?,NOW())", [workspaceId, P, c.id, userId, 'Hi Patricia, a long script line that goes on and on '.repeat(4)]);
  const ct = await contracts.saveTemplate(scope, { name: 'Service agreement', body: contracts.SAMPLE });
  const kk = await contracts.createContract(scope, { template_id: ct.id, contact_id: c.id });
  const pages = [
    `/crm/campaigns?project=${P}&edit=${k.id}`, `/crm/campaigns?project=${P}`, `/crm/campaigns?project=${P}&tab=templates&template=${tpl.id}`,
    `/crm/contacts?project=${P}&contact=${c.id}`, `/crm/contacts?project=${P}&tab=restore`,
    `/crm/workflows?project=${P}&w=${w.id}`, `/crm/workflows?project=${P}`,
    `/crm/manual-actions?project=${P}`, `/crm/audit-log?project=${P}`, `/crm/contracts?project=${P}&contract=${kk.id}`, `/crm/contracts?project=${P}&tab=templates`,
    `/crm/email-settings?project=${P}`,
  ];
  for (const u of pages) assert.equal((await b.get(u)).statusCode, 200, u);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: sess, rh_project: P });
    for (const u of pages) {
      const m = await phone.open(base + u);
      assert.equal(m.overflow, false, `${u}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.ok(m.tabsVisible, `${u}: bottom tabs`);
      assert.deepEqual(m.navAbove, [], `${u}: nav list above main`);
    }
    // Open the editor's details and the phone preview, then measure again.
    await phone.open(`${base}/crm/campaigns?project=${P}&edit=${k.id}`);
    const opened = await phone.evaluate("(() => { document.querySelectorAll('[data-email-editor] details').forEach(d => d.open = true); return document.querySelectorAll('[data-email-editor] details[open]').length; })()");
    assert.ok(opened >= 3);
    const after = await phone.evaluate(`(() => ({ sw: document.documentElement.scrollWidth }))()`);
    assert.ok(after.sw <= 390, `editor open: page width ${after.sw}`);
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const u of [pages[0], pages[3], pages[5], pages[7]]) {
      const d = await phone.open(base + u);
      assert.equal(d.tabsVisible, false, `${u}: no bottom tabs on desktop`);
      // MEASURE() compares against the phone width it was launched with, so check the desktop width directly.
      const dw = await phone.evaluate('document.documentElement.scrollWidth');
      assert.ok(dw <= 1280, `${u}: desktop page width ${dw}px`);
      assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.rail')).display"), 'grid', `${u}: rail on desktop`);
    }
  } finally { await phone.close(); }
});
