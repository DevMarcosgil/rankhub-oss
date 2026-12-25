// test/crm.workflow-w44.browser.test.js - GHL parity W4.4 in a real Chrome: the workflow builder's switcher, the Resolve errors list
// with its jump to a step, the team note saved with Ctrl+S (and the line that says who can read it), the shortcut list, copy and
// paste of a plain step, a webhook step copied and pasted by an owner (real values kept) and refused for a member, keys ignored
// while text is selected or a field has focus, the resizable and full-screen side panel, no sideways scroll at 390 px, and a page
// with every flag off that has none of the new controls. Needs MariaDB and Chrome (CHROME env or the usual install); skips without
// Chrome. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME, MEASURE } = await import('../scripts/lib/cdp-phone.mjs');

const FLAGS = ['workflowNotes', 'workflowResolveErrors', 'workflowSwitcher', 'workflowPanelResize', 'workflowShortcuts'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const CHROME = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const WEBHOOK_URL = 'https://hooks.example.com/w44-check';

// One owner, one project, two workflows. The first has an unfinished step, a team note on the workflow, a plain step, a branch
// and a webhook step with its own request. A member of the same workspace (role member) is created for the refusal check.
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w44-browser@example.com', password: 'longenough123', workspaceName: 'W44 Browser Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w44.example.com']);
  const projectId = Number(p.insertId);
  const def = { notes: 'Team: check the wording', trigger: { type: '', filters: {} }, steps: [
    { id: 's1', type: 'add_note', config: {} },
    { id: 's2', type: 'add_note', config: { body: 'Hello from the example' } },
    { id: 'b1', type: 'if_else', config: { field: 'custom.tier', op: 'eq', value: 'gold', then: 'w1', else: 'end' } },
    { id: 'w1', type: 'webhook_custom_webhook', config: { url: WEBHOOK_URL, method: 'POST' } },
  ] };
  const w1 = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?,'manual')", [workspaceId, projectId, 'Builder check', JSON.stringify(def)]);
  const w2 = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft','{}','manual')", [workspaceId, projectId, 'Second flow']);
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, ?, ?, ?, ?, NOW())", [workspaceId, 'w44-member@example.com', hashPassword('longenough123'), 'Mem Ber', 'member']);
  await q("INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,'member')", [m.insertId, workspaceId]);
  return { workspaceId, userId, memberId: Number(m.insertId), projectId, wid: Number(w1.insertId), wid2: Number(w2.insertId) };
}

// Opens the builder in a real Chrome as the owner (or the member). Returns the page helpers and the function that closes both.
async function openBuilder(s, { as = 'owner', width = 1280, mobile = false } = {}) {
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
  const uid = as === 'member' ? s.memberId : s.userId;
  await phone.setCookies(base, { rh_session: signSession({ uid, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: s.projectId });
  await phone.open(`${base}/crm/workflows?project=${s.projectId}&w=${s.wid}`);
  await wait(800);
  const close = async () => { config.appUrl = was; await phone.close(); await app.close(); };
  return { phone, close };
}

const KEY = (k, extra = '') => `(() => { const r = document.querySelector('[data-wf-builder]'); r.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ${extra} bubbles: true })); return true; })()`;

test('W4.4 (Chrome, owner): switcher, Resolve errors with a jump, team note saved with Ctrl+S and its reader line, shortcuts, copy and paste, webhook copy keeps its real values, selection and focus keep their keys, no sideways scroll at 390 px', { skip: CHROME }, async () => {
  for (const k of FLAGS) config.crm[k] = true;
  const s = await setup();
  const b = await openBuilder(s);
  try {
    const page = (expr) => b.phone.evaluate(expr);
    assert.equal(await page(`!!document.querySelector('[data-wf-builder]')`), true, 'the builder is on the page');
    // D-A3-010: the switcher lists both workflows
    assert.equal(await page(`document.querySelectorAll('select[data-wf-switch] option').length`), 2, 'the switcher lists the project workflows');
    // D-A3-012: the problem count opens the list; "Go to step" opens that step with its team note
    await page(`document.querySelector('[data-wf-problems]').click()`);
    await wait(300);
    const items = await page(`[...document.querySelectorAll('.wf-b-problems li')].map((li) => li.textContent)`);
    assert.ok(items.length >= 1 && /^Step 1 /.test(items[0]), `the list names step 1: ${JSON.stringify(items)}`);
    await page(`[...document.querySelectorAll('.wf-b-problems button')][0].click()`);
    await wait(300);
    assert.equal(await page(`!!document.querySelector('textarea[aria-label="Team note on this step"]')`), true, 'the step drawer has the team note');
    assert.match(await page(`document.querySelector('[data-wf-panel]').textContent`), /Everyone who can open this workflow can read notes\./, 'the note box says who can read it');
    // D-A3-007: type a note on step 1, press Save action in the drawer, then Ctrl+S
    await page(`(() => { const t = document.querySelector('textarea[aria-label="Team note on this step"]'); t.value = 'Ask Marcos before the send'; return true; })()`);
    await page(`[...document.querySelectorAll('[data-wf-panel] button')].find((x) => x.textContent.trim() === 'Save action').click()`);
    await wait(300);
    await page(KEY('s', 'ctrlKey: true,'));
    await wait(1500);
    const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [s.wid])).draft_definition);
    assert.equal(stored.steps[0].note, 'Ask Marcos before the send', 'the note is in the draft');
    assert.equal(stored.notes, 'Team: check the wording', 'the workflow note is kept');
    // D-A3-008: "?" lists the shortcuts; Escape closes the list
    await page(KEY('?'));
    assert.equal(await page(`!document.querySelector('.wf-b-keys').hidden`), true, '? opens the shortcut list');
    await page(KEY('Escape'));
    assert.equal(await page(`document.querySelector('.wf-b-keys').hidden`), true, 'Escape closes it');
    // D-A3-008: copy the open step (step 2) and paste it after it
    await page(`document.querySelector('[data-step="s2"]').click()`);
    await wait(300);
    await page(KEY('c', 'ctrlKey: true,'));
    await page(KEY('v', 'ctrlKey: true,'));
    await wait(300);
    const diag = await page(`JSON.stringify({ status: document.querySelector('[data-wf-status]').textContent, steps: [...document.querySelectorAll('[data-step]')].map((x) => x.dataset.step) })`);
    assert.equal(await page(`!!document.querySelector('[data-step="s2_c1"]')`), true, `the pasted copy is on the canvas: ${diag}`);
    // a branch step is not copied: the reason shows, nothing is pasted
    await page(`document.querySelector('[data-step="b1"]').click()`);
    await wait(300);
    await page(KEY('c', 'ctrlKey: true,'));
    await wait(200);
    assert.match(await page(`document.querySelector('[data-wf-status]').textContent`), /branch step cannot be copied/, 'a branch is refused with the reason');
    // fix 3, owner: a webhook step copied and pasted keeps its real request values after a save
    await page(`document.querySelector('[data-step="w1"]').click()`);
    await wait(300);
    await page(KEY('c', 'ctrlKey: true,'));
    await wait(200);
    assert.match(await page(`document.querySelector('[data-wf-status]').textContent`), /^Copied /, 'an owner may copy a webhook step');
    await page(KEY('v', 'ctrlKey: true,'));
    await wait(300);
    assert.equal(await page(`!!document.querySelector('[data-step="w1_c1"]')`), true, 'the webhook copy is on the canvas');
    await page(KEY('s', 'ctrlKey: true,'));
    await wait(1500);
    const withCopy = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [s.wid])).draft_definition);
    const copied = withCopy.steps.find((x) => x.id === 'w1_c1');
    assert.ok(copied, 'the webhook copy is saved');
    assert.equal(copied.config.url, WEBHOOK_URL, 'the copy keeps the real URL');
    assert.equal(copied.config.method, 'POST', 'the copy keeps the real method');
    // fix 7: with text selected on the page, Ctrl+C is the page's; with focus in a field, the keys are the field's
    await page(`document.querySelector('[data-wf-status]').textContent = 'MARK'`);
    await page(`document.querySelector('[data-step="s2"]').click()`);
    await wait(300);
    await page(`(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('[data-wf-panel]')); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r); return true; })()`);
    await page(KEY('c', 'ctrlKey: true,'));
    await wait(150);
    assert.equal(await page(`document.querySelector('[data-wf-status]').textContent`), 'MARK', 'Ctrl+C with selected page text is not taken by the builder');
    await page(`window.getSelection().removeAllRanges()`);
    await page(`(() => { document.querySelector('textarea[aria-label="Team note on this step"]').focus(); return true; })()`);
    await page(KEY('c', 'ctrlKey: true,'));
    await wait(150);
    assert.equal(await page(`document.querySelector('[data-wf-status]').textContent`), 'MARK', 'Ctrl+C in a field is not taken by the builder');
    await page(`document.activeElement && document.activeElement.blur()`);
    // D-A3-011: the side panel has a grip; the arrow keys widen it; full screen toggles
    const before = await page(`document.querySelector('[data-wf-panel]').getBoundingClientRect().width`);
    await page(`(() => { const g = document.querySelector('.wf-b-grip'); g.focus(); g.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); return true; })()`);
    const after = await page(`document.querySelector('[data-wf-panel]').getBoundingClientRect().width`);
    assert.ok(after > before, `the grip widens the panel: ${before} -> ${after}`);
    await page(`document.querySelector('[data-wf-full]').click()`);
    assert.equal(await page(`document.querySelector('[data-wf-builder]').classList.contains('wf-b-full')`), true, 'full screen is on');
    await page(`document.querySelector('[data-wf-full]').click()`);
  } finally { await b.close(); }
  // 390 px: the builder fits, no sideways scroll
  const m = await openBuilder(s, { width: 390, mobile: true });
  try {
    const meas = await m.phone.evaluate(MEASURE(390));
    assert.equal(meas.overflow, false, `no sideways scroll at 390 px: ${JSON.stringify(meas).slice(0, 300)}`);
  } finally { await m.close(); }
});

test('W4.4 (Chrome, member): a member cannot copy the webhook step (refused with the reason); the page has no real request values', { skip: CHROME }, async () => {
  for (const k of FLAGS) config.crm[k] = true;
  const s = await setup();
  const b = await openBuilder(s, { as: 'member' });
  try {
    const page = (expr) => b.phone.evaluate(expr);
    assert.equal(await page(`!!document.querySelector('[data-wf-builder]')`), true, 'the member can open the builder');
    await page(`document.querySelector('[data-step="w1"]').click()`);
    await wait(300);
    await page(KEY('c', 'ctrlKey: true,'));
    await wait(200);
    const memberDiag = await page(`JSON.stringify({ status: document.querySelector('[data-wf-status]').textContent, sel: String(window.getSelection()), active: document.activeElement && document.activeElement.tagName, panelHidden: document.querySelector('[data-wf-panel]').hidden, hasKeys: !!document.querySelector('.wf-b-keys'), w44: typeof window.__x })`);
    assert.match(await page(`document.querySelector('[data-wf-status]').textContent`), /Only an owner or admin can copy a webhook step/, `the member is told why: ${memberDiag}`);
    assert.equal(await page(`!!document.querySelector('[data-step="w1_c1"]')`), false, 'nothing is pasted');
    // the page carries only the host of the webhook, not its full request
    const html = await page(`document.getElementById('wf-builder-data').textContent`);
    assert.equal(html.includes('/w44-check'), false, 'the member page has no webhook path');
  } finally { await b.close(); }
});

test('W4.4 (Chrome): with every flag off, the builder page has none of the new controls, styles or keys', { skip: CHROME }, async () => {
  const s = await setup();
  const b = await openBuilder(s);
  try {
    const page = (expr) => b.phone.evaluate(expr);
    assert.equal(await page(`!!document.querySelector('[data-wf-builder]')`), true);
    assert.equal(await page(`!!document.querySelector('select[data-wf-switch]')`), false, 'no switcher');
    assert.equal(await page(`!!document.querySelector('.wf-b-keys')`), false, 'no shortcut list');
    assert.equal(await page(`!!document.querySelector('[data-wf-full]')`), false, 'no full screen button');
    assert.equal(await page(`!!document.querySelector('.wf-b-grip')`), false, 'no resize grip');
    assert.equal(await page(`!!document.querySelector('link[href*="crm-workflow-w44"]')`), false, 'no W4.4 stylesheet');
    await page(`document.querySelector('[data-wf-problems]').click()`);
    await wait(200);
    assert.equal(await page(`!!document.querySelector('.wf-b-problems')`), false, 'the problem count does not open a list');
  } finally { await b.close(); }
});
