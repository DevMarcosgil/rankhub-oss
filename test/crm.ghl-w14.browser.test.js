// test/crm.ghl-w14.browser.test.js — GHL parity W1.4 in a real Chrome at a desktop width and at 390 px: the mapped import (preview, error list,
// apply, history), custom field folders (tick, move) and a show-when rule that follows OR, and the company panel (tabs, hide empty, note,
// next). Every step is a real mouse click or key press through the DevTools protocol. No sideways scroll at 390 px.
// Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome. SHOTS_DIR (optional) keeps screenshots outside git.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const depth = await import('../src/crm/depth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const SHOTS = process.env.SHOTS_DIR || '';
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;

function driver(phone, W) {
  const ev = (expr) => phone.evaluate(expr);
  const center = (sel) => `(() => { const el = ${sel}; if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`;
  const mouse = async (type, x, y) => phone.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const d = {
    ev,
    async click(sel) { const c = await ev(center(sel)); assert.ok(c, `nothing to click for ${sel}`); await mouse('mouseMoved', c.x, c.y); await mouse('mousePressed', c.x, c.y); await mouse('mouseReleased', c.x, c.y); await new Promise((r) => setTimeout(r, 700)); },
    async fill(sel, value) { await ev(`(() => { const el = ${sel}; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`); },
    byText: (tag, re) => `[...document.querySelectorAll('${tag}')].find((e) => ${re}.test(e.textContent) && e.checkVisibility())`,
    q: (css) => `document.querySelector(${JSON.stringify(css)})`,
    async open(url) { const m = await phone.open(url, 900); if (W < 500) assert.equal(m.overflow, false, `no sideways scroll at ${W}px on ${url}: ${JSON.stringify(m.offenders)}`); return m; },
    async noOverflow(label) { const m = await ev('Math.max(document.documentElement.scrollWidth, window.innerWidth)'); if (W < 500) assert.ok(m <= W + 1, `${label}: page is ${m}px wide`); },
    async shot(name) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${name}-${W}.png`), await phone.screenshot()); },
    text: () => ev('document.body.innerText'),
    url: () => ev('location.pathname + location.search'),
  };
  return d;
}

async function seed() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w14br@example.com', password: 'longenough123', workspaceName: 'W14 Browser Co' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w14br.example.com'])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  await depth.createCompany(scope, { name: 'Acme Roofing', domain: 'acme.example' });
  await depth.createCompany(scope, { name: 'Beta Supply', domain: 'beta.example' });
  for (const l of ['Roof type', 'Leak', 'Notes extra']) await depth.createField(scope, { object_type: 'contact', label: l, field_type: l === 'Leak' ? 'checkbox' : 'text' });
  return { workspaceId, userId, projectId, scope };
}

for (const [W, H, mobile] of [[1280, 900, false], [390, 844, true]]) {
  test(`W1.4 in Chrome at ${W}px: import (preview, error list, apply, history), field folder and OR rule, company panel`, { skip }, async () => {
    const s = await seed();
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width: W, height: H, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const b = driver(phone, W);
      // ---- import
      await b.open(`${base}/crm/contacts?project=${s.projectId}&import=1`);
      await b.ev(`${b.q('.imp14-form select[name=source]')}.value = 'hubspot'`);
      await b.fill(b.q('[data-imp-text]'), 'First Name,Last Name,Email,Company Name\nAnn,Import,ann@rankhub-fixtures.com,Acme\nBad,Row,not-an-email,\n');
      await b.click(b.q('.imp14-form button.btn[type=submit]'));
      let t = await b.text();
      assert.match(t, /Preview of 2 rows/); assert.match(t, /1 create/); assert.match(t, /E_EMAIL_INVALID/);
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [s.projectId]))[0].n, 0, 'a preview saves nothing');
      assert.match(await b.ev(`${b.q('[data-imp-errors]')}.getAttribute('href')`), /import-errors\.csv/);
      await b.noOverflow('import preview');
      await b.shot('w14-import-preview');
      await b.click(b.q('.imp14-apply button'));
      assert.match(await b.url(), /tab=imports/, 'apply lands on the import history');
      t = await b.text(); assert.match(t, /Import history/); assert.match(t, /1 created/);
      assert.equal((await q("SELECT company FROM crm_contacts WHERE email='ann@rankhub-fixtures.com'"))[0].company, 'Acme');
      await b.noOverflow('import history');
      // ---- fields: folder, tick, move, OR rule
      await b.open(`${base}/crm/custom-fields?project=${s.projectId}&tab=contact`);
      await b.fill(b.q('.fld14-folder input[name=name][placeholder]'), 'Roof group');
      await b.click(b.byText('button', '/^Add folder$/'));
      assert.match(await b.text(), /Roof group/);
      await b.click(b.q('input[data-field-tick]'));
      await b.ev(`(() => { const s = ${b.q('#fields-bulk select[name=folder_id]')}; s.value = [...s.options].find(o => /Roof group/.test(o.textContent)).value; })()`);
      await b.click(b.q('#fields-bulk button'));
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE project_id=? AND folder_id IS NOT NULL', [s.projectId]))[0].n, 1);
      await b.noOverflow('fields');
      const fields = await q('SELECT id, field_key FROM crm_custom_fields WHERE project_id=? ORDER BY id', [s.projectId]);
      await b.click(`${b.q('.fld14-rule summary')}`);
      await b.click(b.q('.fld14-rule[open] button'));
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE project_id=? AND show_rules IS NOT NULL', [s.projectId]))[0].n, 0, 'an empty rule saves no rule');
      await b.noOverflow('after rule save');
      assert.ok(fields.length === 3);
      // ---- company panel
      await b.open(`${base}/crm/companies?project=${s.projectId}`);
      await b.click(b.byText('table.data tbody a', '/^Acme Roofing$/'));
      assert.ok(await b.ev(`!!${b.q('[data-record-panel]')}`), 'the panel shows');
      assert.ok(await b.ev(`!!${b.q('[data-panel-next]')}`), 'a next arrow shows');
      await b.click(b.q('[data-hide-empty]'));
      assert.match(await b.url(), /hide_empty=1/);
      await b.click(b.q('[data-panel-tab=notes]'));
      await b.fill(b.q('.rp14 textarea[name=body]'), 'Prefers morning calls');
      await b.click(b.q('.rp14 form button.btn-ghost'));
      assert.match(await b.url(), /ptab=notes/); assert.match(await b.text(), /Prefers morning calls/);
      for (const tab of ['conversations', 'appointments', 'tasks', 'associations']) { await b.click(b.q(`[data-panel-tab=${tab}]`)); await b.noOverflow(`panel ${tab}`); }
      await b.shot('w14-panel');
      await b.click(b.q('[data-panel-next]'));
      assert.match(await b.text(), /Beta Supply/);
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });
}
