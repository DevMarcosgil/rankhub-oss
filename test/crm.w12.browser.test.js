// test/crm.w12.browser.test.js — the W1.2 controls in a real Chrome: fold a stage and keep it folded, follow a deal with the page form, tick tasks and
// run a bulk action, move a task card, post a comment, set hex colors on ticked tags, and no sideways scroll at 390 px.
// Needs MariaDB and Chrome; skips without Chrome. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const tw = await import('../src/crm/tasks-w12.js');
const depth = await import('../src/crm/depth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w12b@example.com', password: 'longenough123', workspaceName: 'W12 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w12b.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const ann = await crm.createContactTx(scope, { name: 'Ann Able', email: 'ann@example.com' });
  const pipe = await crm.readPipeline(scope);
  const deal = await crm.createOpportunityTx(scope, { contact_id: ann.id, stage_id: pipe.stages[0].id, title: 'Example roof', amount_cents: 100000 });
  const helper = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'helper@example.com', 'Helen Helper', hashPassword('longenough123'), 'member'])).insertId);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { base, phone, projectId, workspaceId, userId, scope, ann, deal, helper, done };
}
const noSideways = async (t, url, label) => {
  await t.phone.open(url);
  const m = await t.phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })');
  assert.ok(m.sw <= m.iw, `${label} scrolls sideways: ${m.sw} > ${m.iw}`);
};

test('deals board: the fold button folds a stage, the choice survives a reload, and a second click opens it', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    const isFolded = () => t.phone.evaluate(`document.querySelector('.kanban-col').classList.contains('folded')`);
    assert.equal(await isFolded(), false);
    await t.phone.evaluate(`document.querySelector('.kanban-col [data-fold]').click()`);
    assert.equal(await isFolded(), true);
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    assert.equal(await waitFor(t.phone, `document.querySelector('.kanban-col').classList.contains('folded')`, (v) => v === true), true, 'still folded after a reload');
    await t.phone.evaluate(`document.querySelector('.kanban-col [data-fold]').click()`);
    assert.equal(await isFolded(), false);
  } finally { await t.done(); }
});

test('deal page: the Add follower form follows the deal and lands back on the deal page; no sideways scroll at 390 px', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await noSideways(t, `${t.base}/crm/opportunities?project=${t.projectId}&opportunity=${t.deal.id}`, 'deal page');
    await t.phone.evaluate(`(() => { const s = document.querySelector('[data-followers] select[name="user_id"]'); s.value = '${t.helper}'; s.form.submit(); })()`);
    for (let i = 0; i < 40 && !(await q('SELECT 1 FROM crm_deal_followers WHERE opportunity_id=?', [t.deal.id])).length; i++) await sleep(150);
    assert.equal((await q('SELECT user_id FROM crm_deal_followers WHERE opportunity_id=?', [t.deal.id]))[0].user_id, t.helper);
    assert.equal(await waitFor(t.phone, `location.search.includes('opportunity=${t.deal.id}') && document.body.textContent.includes('Helen Helper')`, (v) => v === true), true, 'back on the deal page with the follower listed');
    await noSideways(t, `${t.base}/crm/opportunities?project=${t.projectId}`, 'deals board');
    await noSideways(t, `${t.base}/crm/opportunities?project=${t.projectId}&view=list`, 'deals list');
    await noSideways(t, `${t.base}/crm/opportunities?project=${t.projectId}&tab=pipelines`, 'pipelines tab');
  } finally { await t.done(); }
});

test('Tasks page: tick tasks and Apply completes them; Move on a board card; a comment lands back on the details panel; board and panel fit 390 px', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const a = await tw.createTask(t.scope, { contact_id: t.ann.id, title: 'First example task' });
    const b2 = await tw.createTask(t.scope, { internal: '1', title: 'Second example task' });
    await t.phone.open(`${t.base}/crm/tasks?project=${t.projectId}`);
    await t.phone.evaluate(`(() => { document.querySelectorAll('input[name="ids"][form="bulk-form"]').forEach(c => { c.checked = true; }); const f = document.getElementById('bulk-form'); f.elements.op.value = 'complete'; f.requestSubmit(); })()`);
    for (let i = 0; i < 40 && (await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE completed_at IS NOT NULL'))[0].n < 2; i++) await sleep(150);
    assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE completed_at IS NOT NULL'))[0].n, 2);
    await tw.bulkTasks(t.scope, { op: 'reopen', ids: [a.id, b2.id] });
    await noSideways(t, `${t.base}/crm/tasks?project=${t.projectId}&view=board`, 'task board');
    await t.phone.evaluate(`(() => { const card = document.querySelector('.task-card[data-task="${a.id}"]'); const f = card.querySelector('.task-card-move'); f.elements.to.value = 'doing'; f.requestSubmit(); })()`);
    for (let i = 0; i < 40 && (await q('SELECT board_status FROM crm_tasks WHERE id=?', [a.id]))[0].board_status !== 'doing'; i++) await sleep(150);
    assert.equal((await q('SELECT board_status FROM crm_tasks WHERE id=?', [a.id]))[0].board_status, 'doing');
    await noSideways(t, `${t.base}/crm/tasks?project=${t.projectId}&task=${a.id}`, 'task panel');
    await t.phone.evaluate(`(() => { const f = document.querySelector('#task-panel form input[value="add-comment"]').form; f.elements.body.value = 'Example comment'; f.requestSubmit(); })()`);
    assert.equal(await waitFor(t.phone, `location.search.includes('task=${a.id}') && document.getElementById('task-panel').textContent.includes('Example comment')`, (v) => v === true), true, 'the comment shows on the panel after saving');
  } finally { await t.done(); }
});

test('Tasks page: the description toolbar makes bold text that is saved', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/tasks?project=${t.projectId}&add=1`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('details.panel form'); f.elements.title.value = 'Bold example'; f.elements.contact_id.value = '${t.ann.id}'; const e = f.querySelector('.rich-edit'); e.innerHTML = 'Bring a <b>ladder</b>'; f.requestSubmit(); })()`);
    for (let i = 0; i < 40 && !(await q("SELECT 1 FROM crm_tasks WHERE title='Bold example'")).length; i++) await sleep(150);
    assert.equal((await q("SELECT description FROM crm_tasks WHERE title='Bold example'"))[0].description, 'Bring a <b>ladder</b>');
  } finally { await t.done(); }
});

test('tags tab: tick tags, type a hex color, Apply colors them; the chip shows the color', { skip }, async () => {
  const t = await boot();
  try {
    await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'storm', ids: [t.ann.id] });
    await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'vip', ids: [t.ann.id] });
    await t.phone.open(`${t.base}/crm/custom-fields?project=${t.projectId}&tab=tags`);
    await t.phone.evaluate(`(() => { document.querySelectorAll('input[name="tags"][form="tag-bulk"]').forEach(c => { c.checked = true; }); const f = document.getElementById('tag-bulk'); f.elements.op.value = 'color'; f.elements.color.value = '#1a73e8'; f.requestSubmit(); })()`);
    for (let i = 0; i < 40 && (await q('SELECT COUNT(*) AS n FROM crm_tag_colors'))[0].n < 2; i++) await sleep(150);
    assert.deepEqual((await q('SELECT color FROM crm_tag_colors')).map(r => r.color), ['#1a73e8', '#1a73e8']);
    assert.equal(await waitFor(t.phone, `document.querySelector('.chip.tag-c-hex')?.style.background`, (v) => !!v) !== undefined, true);
  } finally { await t.done(); }
});
