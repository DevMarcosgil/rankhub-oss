// test/crm.deal-record.browser.test.js — drag a deal card to another stage in a real Chrome, the failure path, the delete-note
// confirm, and the deal page at phone width. The drag is dispatched as DragEvents on the card and the column (headless Chrome
// cannot start a native OS drag); the save is the page's own fetch to the existing move. Needs MariaDB and Chrome; skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'drag@example.com', password: 'longenough123', workspaceName: 'Drag Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'drag.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: 'casey@example.com' });
  const pipe = await crm.readPipeline(scope);
  const stages = pipe.stages;
  const deal = await crm.createOpportunityTx(scope, { contact_id: contact.id, stage_id: stages[0].id, title: 'Roof repair', amount_cents: 250000 });
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, stages, deal, contact, scope, done };
}
const DRAG = (dealId, stageId) => `(() => {
  const card = document.querySelector('.kanban-card[data-deal="${dealId}"]'); const col = document.querySelector('.kanban-col[data-stage="${stageId}"]');
  if (!card || !col) return { error: 'no card or column' };
  const dt = new DataTransfer(); const ev = (t, el) => el.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
  ev('dragstart', card); ev('dragenter', col); ev('dragover', col); ev('drop', col); ev('dragend', card); return { ok: true };
})()`;
const WHERE = (dealId) => `(() => { const c = document.querySelector('.kanban-card[data-deal="${dealId}"]'); const col = c && c.closest('.kanban-col'); return col ? Number(col.dataset.stage) : null; })()`;
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}

test('drag a card to another stage: it saves, survives a reload, and records the move', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    assert.equal(await t.phone.evaluate(WHERE(t.deal.id)), t.stages[0].id, 'starts in the first stage');
    assert.equal((await t.phone.evaluate(DRAG(t.deal.id, t.stages[1].id))).ok, true);
    await waitFor(t.phone, `document.readyState`, (v) => v === 'complete');
    const row = await (async () => { for (let i = 0; i < 40; i++) { const r = (await q('SELECT stage_id FROM crm_opportunities WHERE id=?', [t.deal.id]))[0]; if (r.stage_id === t.stages[1].id) return r; await sleep(150); } return null; })();
    assert.ok(row, 'the new stage was saved');
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    assert.equal(await t.phone.evaluate(WHERE(t.deal.id)), t.stages[1].id, 'still in the new stage after a reload');
    assert.equal((await q("SELECT 1 FROM crm_activity WHERE entity_id=? AND action='opportunity.moved'", [t.deal.id])).length, 1);
    // dropping on the column it is already in changes nothing and sends nothing
    await t.phone.evaluate(DRAG(t.deal.id, t.stages[1].id));
    await sleep(500);
    assert.equal((await q("SELECT 1 FROM crm_activity WHERE entity_id=? AND action='opportunity.moved'", [t.deal.id])).length, 1);
  } finally { await t.done(); }
});

test('a drag the server refuses puts the card back and shows an error', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    // someone else moves the deal after this page loaded: the drag's expected stage is now stale
    await q('UPDATE crm_opportunities SET stage_id=? WHERE id=?', [t.stages[2].id, t.deal.id]);
    await t.phone.evaluate(DRAG(t.deal.id, t.stages[1].id));
    const err = await waitFor(t.phone, `(() => { const e = document.querySelector('[data-board-error]'); return e && !e.hidden ? e.textContent.trim() : ''; })()`, (v) => !!v);
    assert.match(String(err), /Stage changed|refresh/i, `an error shows: "${err}"`);
    assert.equal(await t.phone.evaluate(WHERE(t.deal.id)), t.stages[0].id, 'the card returned to the column it came from');
    assert.equal((await q('SELECT stage_id FROM crm_opportunities WHERE id=?', [t.deal.id]))[0].stage_id, t.stages[2].id, 'nothing was saved');
  } finally { await t.done(); }
});

test('the Move dropdown still moves a card (keyboard and phone path)', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('.kanban-card[data-deal="${t.deal.id}"] form input[value="move"]').form; f.querySelector('select[name="stage_id"]').value = '${t.stages[1].id}'; f.requestSubmit(); })()`);
    const row = await (async () => { for (let i = 0; i < 40; i++) { const r = (await q('SELECT stage_id FROM crm_opportunities WHERE id=?', [t.deal.id]))[0]; if (r.stage_id === t.stages[1].id) return r; await sleep(150); } return null; })();
    assert.ok(row);
  } finally { await t.done(); }
});

test('the deal page: add a note, confirm before deleting it, and no sideways scroll at 390 px', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const url = `${t.base}/crm/opportunities?project=${t.projectId}&opportunity=${t.deal.id}`;
    const m = await t.phone.open(url);
    const flow = await t.phone.evaluate(`({ sw: document.documentElement.scrollWidth, iw: innerWidth })`);
    assert.ok(flow.sw <= flow.iw, `deal page scrolls sideways: ${flow.sw} > ${flow.iw}`);
    assert.ok(m, 'measured');
    await t.phone.evaluate(`(() => { const f = document.querySelector('form input[value="add-deal-note"]').form; f.querySelector('textarea[name="body"]').value = 'Chrome note'; f.requestSubmit(); })()`);
    assert.equal(await waitFor(t.phone, `document.body.textContent.includes('Chrome note')`, (v) => v === true), true, 'the note is listed');
    // Cancel keeps the note
    await t.phone.evaluate(`window.confirm = () => false; document.querySelector('form input[value="delete-deal-note"]').form.querySelector('button').click();`);
    await sleep(600);
    assert.equal((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE opportunity_id=?', [t.deal.id]))[0].n, 1, 'Cancel keeps the note');
    await t.phone.evaluate(`window.confirm = () => true; document.querySelector('form input[value="delete-deal-note"]').form.querySelector('button').click();`);
    for (let i = 0; i < 40 && Number((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE opportunity_id=?', [t.deal.id]))[0].n) !== 0; i++) await sleep(150);
    assert.equal((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE opportunity_id=?', [t.deal.id]))[0].n, 0, 'OK deletes it');
    // the board at the same width
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    const b = await t.phone.evaluate(`({ sw: document.documentElement.scrollWidth, iw: innerWidth })`);
    assert.ok(b.sw <= b.iw, `board scrolls sideways: ${b.sw} > ${b.iw}`);
  } finally { await t.done(); }
});
