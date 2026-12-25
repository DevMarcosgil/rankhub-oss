// test/crm.workflow-w44b.browser.test.js - GHL parity W4.4 (second pass) in a real Chrome: the Router step's arms on the canvas (one per
// rule that is on, then the default arm), sticky notes added, coloured, hidden and saved with Ctrl+S, a step that failed in a recent run
// marked with its reason, cut (Ctrl+X) of a plain step and paste (Ctrl+V) after the step before it, and no sideways scroll at 390 px.
// Needs MariaDB and Chrome (CHROME env or the usual install); skips without Chrome. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const FLAGS = ['workflowRouter', 'workflowStickyNotes', 'workflowRunErrors', 'workflowShortcuts'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const CHROME = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = (k, extra = '') => `(() => { const r = document.querySelector('[data-wf-builder]'); r.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ${extra} bubbles: true })); return true; })()`;

// Owner, one project. The flow: p0 -> p (to cut) -> router rt (rule 1 vip -> ta, rule 2 lead -> tb, else tc), each arm a tag step.
// A recent failed run on step ta is in the database for the canvas to mark.
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w44b-browser@example.com', password: 'longenough123', workspaceName: 'W44b Browser Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w44b.example.com']);
  const projectId = Number(p.insertId);
  const draft = { trigger: { type: '', filters: {} }, steps: [
    { id: 'p0', type: 'add_note', config: { body: 'first' } },
    { id: 'p', type: 'add_note', config: { body: 'to cut' } },
    { id: 'rt', type: 'router', config: { r1_field: 'tag', r1_op: 'has', r1_value: 'vip', r1_then: 'ta', r2_field: 'tag', r2_op: 'has', r2_value: 'lead', r2_then: 'tb', else: 'tc' } },
    { id: 'ta', type: 'add_contact_tag', config: { tag: 'vip-routed' } },
    { id: 'tb', type: 'add_contact_tag', config: { tag: 'lead-routed' } },
    { id: 'tc', type: 'add_contact_tag', config: { tag: 'other-routed' } },
  ], stickies: [{ id: 'n1', text: 'Check the gutter quote first', color: 'yellow' }] };
  const w = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?,'manual')", [workspaceId, projectId, 'Router check', JSON.stringify(draft)]);
  const wid = Number(w.insertId);
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)", [workspaceId, projectId, 'Run Rae', 'rae@example.com']);
  const run = await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status) VALUES (?,?,?,0,?,'w44b-browser-1','manual','{}','failed')", [workspaceId, projectId, wid, c.insertId]);
  await q("INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,1,'ta','add_contact_tag','failed','Tag could not be saved')", [workspaceId, projectId, run.insertId]);
  return { workspaceId, userId, projectId, wid };
}

async function openBuilder(s, { width = 1280, mobile = false } = {}) {
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
  await phone.open(`${base}/crm/workflows?project=${s.projectId}&w=${s.wid}`);
  await wait(800);
  const close = async () => { config.appUrl = was; await phone.close(); await app.close(); };
  return { phone, close };
}

test('W4.4 second pass (Chrome, owner): router arms, sticky notes, the failed-run mark, cut and paste, no sideways scroll at 390 px', { skip: CHROME }, async () => {
  for (const k of FLAGS) config.crm[k] = true;
  const s = await setup();
  const b = await openBuilder(s);
  try {
    const page = (expr) => b.phone.evaluate(expr);
    // D-A3-051: the router draws one arm per rule that is on, then the default arm
    const arms = await page(`[...document.querySelectorAll('.wf-b-armlabel')].map((x) => x.textContent)`);
    assert.ok(arms.includes('Rule 1') && arms.includes('Rule 2') && arms.includes('No match'), `router arms: ${JSON.stringify(arms)}`);
    assert.equal(await page(`document.querySelector('.wf-b-arms[data-arms="3"]') !== null`), true, 'the router arms row is marked with three arms');
    // D-A3-012 (run time): the step that failed in a recent run carries the mark and its reason
    assert.equal(await page(`document.querySelector('[data-step="ta"]').classList.contains('wf-b-run-error')`), true, 'the failed step is marked');
    assert.match(await page(`document.querySelector('[data-step="ta"]').textContent`), /failed in a run/);
    assert.equal(await page(`document.querySelector('[data-step="tb"]').classList.contains('wf-b-run-error')`), false, 'other steps are not marked');
    // D-A3-006: the sticky strip shows the saved note; add one, colour it blue, hide and show the strip
    assert.equal(await page(`document.querySelectorAll('.wf-b-sticky').length`), 1);
    await page(`[...document.querySelectorAll('[data-wf-stickies] button')].find((x) => x.textContent.trim() === 'Add sticky note').click()`);
    await wait(300);
    assert.equal(await page(`document.querySelectorAll('.wf-b-sticky').length`), 2, 'a second sticky note is added');
    await page(`(() => { const sel = document.querySelectorAll('.wf-b-sticky select')[1]; sel.value = 'blue'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await wait(300);
    assert.equal(await page(`document.querySelectorAll('.wf-b-sticky[data-color="blue"]').length`), 1, 'the new note is blue');
    await page(`[...document.querySelectorAll('[data-wf-stickies] button')].find((x) => x.textContent.trim() === 'Hide notes').click()`);
    await wait(200);
    assert.equal(await page(`document.querySelectorAll('.wf-b-sticky').length`), 0, 'hidden notes are not drawn');
    await page(`[...document.querySelectorAll('[data-wf-stickies] button')].find((x) => /^Show notes/.test(x.textContent.trim())).click()`);
    await wait(200);
    // D-A3-008: cut the plain step p, then paste it after the step before it (p0)
    await page(`document.querySelector('[data-step="p"]').click()`);
    await wait(300);
    await page(KEY('x', 'ctrlKey: true,'));
    await wait(300);
    assert.equal(await page(`!!document.querySelector('[data-step="p"]')`), false, 'the cut step is off the canvas');
    assert.equal(await page(`!!document.querySelector('[data-step="p0"]')`), true, 'the step before it is still there');
    await page(`document.querySelector('[data-step="p0"]').click()`);
    await wait(300);
    await page(KEY('v', 'ctrlKey: true,'));
    await wait(300);
    assert.equal(await page(`!!document.querySelector('[data-step="p_c1"]')`), true, 'the cut step is pasted back after p0');
    await page(KEY('s', 'ctrlKey: true,'));
    await wait(1500);
    const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [s.wid])).draft_definition);
    assert.equal(stored.steps.some((x) => x.id === 'p'), false, 'the draft has no step p');
    assert.ok(stored.steps.some((x) => x.id === 'p_c1'), 'the draft has the pasted copy');
    assert.equal(stored.steps.find((x) => x.id === 'rt').config.r2_then, 'tb', 'the router keeps its rule targets');
    assert.deepEqual(stored.stickies.map((x) => x.text), ['Check the gutter quote first', 'Note'], 'both sticky notes are saved');
    assert.equal(stored.stickies[1].color, 'blue');
  } finally {
    await b.close();
  }
});

test('W4.4 second pass (Chrome, owner): the builder fits 390 px with no sideways scroll', { skip: CHROME }, async () => {
  for (const k of FLAGS) config.crm[k] = true;
  const s = await setup();
  const b = await openBuilder(s, { width: 390, mobile: true });
  try {
    const wide = await b.phone.evaluate(`document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(wide, false, 'no sideways scroll at 390 px');
  } finally {
    await b.close();
  }
});
