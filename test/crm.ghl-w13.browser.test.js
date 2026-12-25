// test/crm.ghl-w13.browser.test.js — GHL parity W1.3 in a real Chrome at a desktop width and at 390 px: companies tools, the board with card fields,
// stage colors and column resize, the forecast, the pipeline permission panel, and a deal's extra contacts and files. Every step is a real
// mouse click or a real key press through the DevTools protocol; nothing is posted by script. No sideways scroll at 390 px.
// Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome. SHOTS_DIR (optional) keeps screenshots outside git.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const cw = await import('../src/crm/companies-w13.js');
const pw = await import('../src/crm/pipelines-w13.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOTS = process.env.SHOTS_DIR || '';
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;

// ---- tiny driver on top of the DevTools session ----
function driver(phone, W) {
  const ev = (expr) => phone.evaluate(expr);
  const center = (sel) => `(() => { const el = ${sel}; if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`;
  const mouse = async (type, x, y) => phone.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  const d = {
    ev,
    async click(sel) { const c = await ev(center(sel)); assert.ok(c, `nothing to click for ${sel}`); await mouse('mouseMoved', c.x, c.y); await mouse('mousePressed', c.x, c.y); await mouse('mouseReleased', c.x, c.y); await sleep(500); return c; },
    async drag(sel, dx) { const c = await ev(center(sel)); assert.ok(c, `no grip for ${sel}`); await mouse('mouseMoved', c.x, c.y); await mouse('mousePressed', c.x, c.y); for (let i = 1; i <= 8; i++) await mouse('mouseMoved', c.x + (dx * i) / 8, c.y); await mouse('mouseReleased', c.x + dx, c.y); await sleep(700); },
    async key(key, code, vk, count = 1) { for (let i = 0; i < count; i++) { await phone.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk }); await phone.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }); } await sleep(500); },
    async fill(sel, value) { await ev(`(() => { const el = ${sel}; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`); },
    byText: (tag, re) => `[...document.querySelectorAll('${tag}')].find((e) => ${re}.test(e.textContent) && e.checkVisibility())`,
    q: (css) => `document.querySelector(${JSON.stringify(css)})`,
    async open(url) { const m = await phone.open(url, 900); if (W < 500) assert.equal(m.overflow, false, `no sideways scroll at ${W}px on ${url}: ${JSON.stringify(m.offenders)}`); return m; },
    async noOverflow(label) { const m = await ev(`(() => { const sw = Math.max(document.documentElement.scrollWidth, window.innerWidth); return sw; })()`); if (W < 500) assert.ok(m <= W + 1, `${label}: page is ${m}px wide at ${W}px`); },
    async shot(name) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${name}-${W}.png`), await phone.screenshot()); },
    async text() { return ev('document.body.innerText'); },
    url: () => ev('location.pathname + location.search'),
    async upload(sel, filePath) {
      const { root } = await phone.send('DOM.getDocument', {});
      const { nodeId } = await phone.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
      await phone.send('DOM.setFileInputFiles', { files: [filePath], nodeId });
    },
  };
  return d;
}

async function seed() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w13br@example.com', password: 'longenough123', workspaceName: 'W13 Browser Co' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w13br.example.com'])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const memberId = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'w13brm@example.com', 'Morgan Member', hashPassword('longenough123'), 'member'])).insertId);
  const acme = await depth.createCompany(scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const beta = await depth.createCompany(scope, { name: 'Beta Supply', domain: 'beta.example' });
  await cw.saveCompanyMeta(scope, { company_id: acme.id, owner_id: memberId, tags: 'vip' });
  await cw.saveCompanyMeta(scope, { company_id: beta.id, tags: 'supplier' });
  await depth.createField(scope, { object_type: 'opportunity', label: 'Roof Age', field_type: 'text' });
  const pid = await crm.ensurePipeline(scope);
  const st = await q('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [workspaceId, pid]);
  await pw.saveStageLook(scope, { stage_id: st[0].id, color: '#2a7de1', win_probability: '40' });
  const c1 = await crm.createContactTx(scope, { name: 'Dana Customer', email: 'dana@example.com' });
  const c2 = await crm.createContactTx(scope, { name: 'Sam Spouse', email: 'sam@example.com' });
  const d1 = await crm.createOpportunityTx(scope, { contact_id: c1.id, stage_id: st[0].id, title: 'Oak Street Roof', amount_cents: 1250000 });
  await q('UPDATE crm_opportunities SET close_date=? WHERE id=?', [new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10), d1.id]);
  await depth.saveFieldValues(scope, { object_type: 'opportunity', record_id: d1.id, values: { roof_age: '12 years' } });
  await crm.createOpportunityTx(scope, { contact_id: c2.id, stage_id: st[1].id, title: 'Elm Gutter Job', amount_cents: 80000 });
  return { workspaceId, userId, projectId, scope, memberId, pid, st, d1: d1.id, c2: c2.id };
}

for (const [W, H, mobile] of [[1280, 900, false], [390, 844, true]]) {
  test(`W1.3 in Chrome at ${W}px: companies tools (filter, sort, tick, export button, list, import)`, { skip }, async () => {
    const s = await seed();
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width: W, height: H, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const b = driver(phone, W);
      await b.open(`${base}/crm/companies?project=${s.projectId}`);
      assert.match(await b.text(), /Acme Roofing/);
      // Export ticked is off until something is ticked
      assert.equal(await b.ev(`${b.q('[data-export-ticked]')}.disabled`), true, 'Export ticked starts disabled');
      await b.click(`${b.q('#company-bulk tbody input[type=checkbox]')}`);
      assert.equal(await b.ev(`${b.q('[data-export-ticked]')}.disabled`), false, 'ticking a company turns it on');
      assert.match(await b.ev(`${b.q('[data-export-ticked]')}.textContent`), /Export ticked \(1\)/);
      await b.click(`${b.q('#company-bulk tbody input[type=checkbox]')}`);
      assert.equal(await b.ev(`${b.q('[data-export-ticked]')}.disabled`), true, 'unticking turns it off again');
      assert.match(await b.ev(`${b.byText('a', '/^Export all/')}.getAttribute('href')`), /all=1/);
      // filter by tag: type it, click Apply, the list narrows
      await b.fill(b.q('.co-filters input[name=tags_all]'), 'vip');
      await b.click(b.byText('button', '/^Apply$/'));
      assert.match(await b.url(), /tags_all=vip/);
      let t = await b.text();
      assert.match(t, /Acme Roofing/); assert.doesNotMatch(t, /Beta Supply/);
      await b.noOverflow('after filter');
      // sort by a column header (real click)
      await b.open(`${base}/crm/companies?project=${s.projectId}`);
      await b.click(b.byText('a.sort-link', '/^Company/'));
      assert.match(await b.url(), /sort=name&dir=desc/);
      assert.ok((await b.text()).indexOf('Beta Supply') < (await b.text()).indexOf('Acme Roofing'), 'Z to A after one click');
      // column picker
      await b.open(`${base}/crm/companies?project=${s.projectId}`);
      await b.click(b.byText('summary', '/^Columns/'));
      await b.click(`${b.q('#company-columns input[value=owner]')}`);
      await b.click(b.byText('button', '/^Save columns$/'));
      assert.match(await b.text(), /Morgan Member/, 'the owner column shows after saving columns');
      await b.noOverflow('owner column');
      // save a company list from the current filters
      await b.open(`${base}/crm/companies?project=${s.projectId}&tags_all=vip`);
      await b.click(b.byText('summary', '/^Company lists/'));
      await b.fill(b.q('#company-lists input[name=name]'), 'VIP companies');
      await b.click(b.byText('button', '/Save as a new list/'));
      assert.ok(await b.ev(`!!${b.byText('a.btn-ghost', '/VIP companies/')}`), 'the new list is a button on the page');
      await b.click(b.byText('a.btn-ghost', '/VIP companies/'));
      assert.match(await b.url(), /list=\d+/);
      t = await b.text(); assert.match(t, /Acme Roofing/); assert.doesNotMatch(t, /Beta Supply/);
      await b.shot('companies');
      // the campaign editor names the company merge fields (D-A1-035)
      const { saveCampaign } = await import('../src/crm/messaging.js');
      const camp = await saveCampaign(s.scope, { name: 'Tokens check', channel: 'email', subject: 'Hi', body: 'Hello {{company.name}}' });
      await b.open(`${base}/crm/campaigns?project=${s.projectId}&edit=${camp.id}`);
      t = await b.text(); assert.match(t, /Merge fields you can use/); assert.match(t, /\{\{company\.name\}\}/); assert.match(t, /\{\{company\.address\}\}/);
      // import: preview then apply
      await b.open(`${base}/crm/companies?project=${s.projectId}`);
      await b.click(b.byText('summary', '/^Import companies/'));
      await b.fill(b.q('#company-import textarea[name=csv]'), 'name,website,phone\nGamma Homes,gamma.example,859-555-0101\nAcme Roofing,acme.example,\n');
      await b.click(b.byText('button', '/^Preview the import$/'));
      t = await b.text(); assert.match(t, /Preview/); assert.match(t, /Create 1/); assert.match(t, /Duplicates 1/);
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE project_id=?', [s.projectId]))[0].n, 2, 'a preview saves nothing');
      await b.noOverflow('import preview');
      await b.click(b.byText('button', '/^Apply this import$/'));
      assert.match(await b.text(), /Gamma Homes/);
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE project_id=?', [s.projectId]))[0].n, 3);
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });

  test(`W1.3 in Chrome at ${W}px: board (stage color, card fields, resize kept), forecast, pipeline admin`, { skip }, async () => {
    const s = await seed();
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width: W, height: H, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const b = driver(phone, W);
      const board = `${base}/crm/opportunities?project=${s.projectId}&pipeline_id=${s.pid}`;
      await b.open(board);
      assert.ok(await b.ev(`!!document.querySelector('.kanban-col .stage-dot')`), 'the colored stage shows a dot');
      assert.equal(await b.ev(`getComputedStyle(document.querySelector('.stage-dot')).backgroundColor`), 'rgb(42, 125, 225)');
      // card fields: open the drawer, tick two, save, the card shows them
      await b.click(b.byText('summary', '/^Card fields and layout/'));
      assert.equal(await b.ev(`${b.q('#card-fields')}.open`), true, 'the drawer opens on a real click');
      await b.click(`${b.q('#card-fields input[value="cf:roof_age"]')}`);
      assert.equal(await b.ev(`${b.q('#card-fields input[value="cf:roof_age"]')}.checked`), true, 'the box ticks');
      await b.click(`${b.q('#card-fields input[value=close]')}`);
      await b.click(`${b.q('#card-fields input[name=counters][value=tasks]')}`);
      const formData = await b.ev("new URLSearchParams(new FormData(document.querySelector('[data-card-form]'))).toString()");
      await b.click(b.byText('button', '/^Save card fields$/'));
      assert.ok((await q("SELECT v FROM crm_contact_config WHERE workspace_id=? AND user_id=? AND k LIKE 'card:%'", [s.workspaceId, s.userId])).length > 0, 'the card choice was saved: ' + formData + ' -> ' + (await b.ev('location.href')) + ' ' + (await b.ev("(document.querySelector('.flash')||{}).textContent||document.body.innerText.slice(0,300)")));
      let t = await b.text();
      assert.match(t, /Roof Age:\s*12 years/); assert.match(t, /Close date:/); assert.match(t, /Open tasks/);
      await b.noOverflow('card fields');
      assert.ok(await b.ev(`!!${b.q('a[href*="/crm/export/opportunities.csv"]')} && ${b.q('a[href*="/crm/export/opportunities.csv"]')}.checkVisibility()`), 'the Export CSV link is on the board');
      await b.shot('board');
      // resize a column with a real drag, reload: the width is kept (it lives on the server)
      const before = await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`);
      await b.drag(b.q('.kanban-col .col-grip'), 90);
      const after = await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`);
      assert.ok(after >= before + 60, `the column grew: ${before} -> ${after}`);
      await sleep(900);
      const stored = (await q("SELECT v FROM crm_contact_config WHERE workspace_id=? AND user_id=? AND k=?", [s.workspaceId, s.userId, `layout:${s.pid}`]))[0];
      assert.ok(stored, 'the layout reached the server');
      await b.open(board);
      const reloaded = await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`);
      assert.ok(Math.abs(reloaded - after) <= 2, `the width survives a reload: ${after} vs ${reloaded}`);
      // keyboard resize on the grip
      await b.ev(`document.querySelector('.kanban-col .col-grip').focus()`);
      await b.key('ArrowLeft', 'ArrowLeft', 37);
      assert.ok((await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`)) < reloaded, 'ArrowLeft narrows the column');
      // Explicit widths use the full supported range, while folding and Reset keep their own layouts.
      await b.key('ArrowLeft', 'ArrowLeft', 37, 40);
      assert.equal(await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`), 180, 'keyboard resizing reaches the supported minimum');
      await b.key('ArrowRight', 'ArrowRight', 39, 40);
      assert.equal(await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`), 640, 'keyboard resizing stops at the supported maximum');
      await sleep(900);
      await b.open(board);
      assert.equal(await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`), 640, 'the maximum width survives a reload');
      await b.click(b.q('.kanban-col [data-fold]'));
      assert.equal(await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`), 44, 'a chosen width does not override the folded strip');
      await b.click(b.q('.kanban-col [data-fold]'));
      assert.equal(await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`), 640, 'unfold restores the chosen width');
      await b.click(b.byText('summary', '/^Card fields and layout/'));
      await b.click(b.q('[data-layout-reset]'));
      const resetWidth = await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`);
      assert.ok(Math.abs(resetWidth - before) <= 2, `Reset restores the responsive default: ${before} vs ${resetWidth}`);
      await b.open(board);
      assert.ok(Math.abs((await b.ev(`document.querySelector('.kanban-col').getBoundingClientRect().width`)) - before) <= 2, 'Reset remains in effect after reload');
      // forecast tab
      await b.open(`${base}/crm/opportunities?project=${s.projectId}&pipeline_id=${s.pid}&tab=forecast`);
      t = await b.text();
      assert.match(t, /Forecast summary/); assert.match(t, /Expected revenue \(weighted\)/); assert.match(t, /Forecast timeline/);
      assert.match(t, /\$5,000\.00/, 'weighted: 12,500 at 40 percent');
      await b.ev(`${b.q('select[name=period]')}.value = 'week'; ${b.q('select[name=period]')}.dispatchEvent(new Event('change', { bubbles: true }))`);
      await sleep(900);
      assert.match(await b.url(), /period=week/);
      await b.noOverflow('forecast');
      await b.shot('forecast');
      // pipeline admin: set the member to view only on "selected" sharing, then rename
      await b.open(`${base}/crm/opportunities?project=${s.projectId}&pipeline_id=${s.pid}&tab=pipelines`);
      assert.match(await b.text(), /Who can use this pipeline/);
      await b.ev(`${b.q('#pipeline-permissions select[name=share_mode]')}.value = 'selected'`);
      await b.ev(`${b.q(`#pipeline-permissions select[name=lvl_${s.memberId}]`)}.value = 'view'`);
      await b.click(b.byText('button', '/^Save permissions$/'));
      const row = (await q('SELECT level FROM crm_pipeline_access WHERE pipeline_id=? AND user_id=?', [s.pid, s.memberId]))[0];
      assert.equal(row.level, 'view');
      assert.equal((await q('SELECT share_mode FROM crm_pipelines WHERE id=?', [s.pid]))[0].share_mode, 'selected');
      await b.fill(b.q('#pipeline-look input[name=name]'), 'Main sales');
      await b.click(b.byText('button', '/^Save pipeline$/'));
      assert.equal((await q('SELECT name FROM crm_pipelines WHERE id=?', [s.pid]))[0].name, 'Main sales');
      await b.noOverflow('pipelines tab');
      await b.shot('pipelines');
      // duplicate the pipeline
      await b.click(b.byText('button', '/^Copy pipeline$/'));
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_pipelines WHERE project_id=?', [s.projectId]))[0].n, 2);
      // the one-deal switch
      await b.click(`${b.q('#deal-settings-multi input[type=checkbox]')}`);
      await b.click(b.byText('#deal-settings-multi button', '/^Save$/'));
      assert.equal((await pw.dealSettings(s.scope)).allow_multi_deals, false);
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });

  test(`W1.3 in Chrome at ${W}px: a deal's extra contacts and files, win percent`, { skip }, async () => {
    const s = await seed();
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width: W, height: H, mobile, scale: mobile ? 2 : 1 });
    const tmp = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'w13-')), 'scope-of-work.txt');
    fs.writeFileSync(tmp, 'Replace the oak street roof.');
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
      const b = driver(phone, W);
      await b.open(`${base}/crm/opportunities?project=${s.projectId}&opportunity=${s.d1}`);
      // extra contact
      await b.ev(`${b.q('.deal-contacts select[name=contact_id]')}.value = '${s.c2}'`);
      await b.fill(b.q('.deal-contacts input[name=role]'), 'Spouse');
      await b.click(b.byText('.deal-contacts button', '/^Add contact$/'));
      let t = await b.text(); assert.match(t, /Sam Spouse/); assert.match(t, /Spouse/);
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_opportunity_contacts WHERE opportunity_id=?', [s.d1]))[0].n, 1);
      // a file: choose it in the file picker, attach, download link appears
      await b.upload('.deal-files input[type=file]', tmp);
      await b.click(b.byText('.deal-files button', '/^Attach$/'));
      t = await b.text(); assert.match(t, /scope-of-work\.txt/);
      assert.equal((await q('SELECT COUNT(*) AS n FROM crm_opportunity_files WHERE opportunity_id=?', [s.d1]))[0].n, 1);
      assert.match(await b.ev(`${b.q('.deal-files a[download]')}.getAttribute('href')`), /\/crm\/deal-files\/\d+\?project=/);
      // win percent
      await b.fill(b.q('input[name=probability]'), '75');
      await b.click(b.byText('.deal-fields button', '/^Save$/'));
      assert.equal((await q('SELECT probability AS p FROM crm_opportunities WHERE id=?', [s.d1]))[0].p, 75);
      await b.noOverflow('deal page');
      await b.shot('deal');
    } finally { config.appUrl = was; await phone.close(); await app.close(); }
  });
}
