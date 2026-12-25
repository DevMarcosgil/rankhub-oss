// Pass B (Dec 20, 2026): the dead-button family on the Classic job surfaces. Every destructive
// form on the job page, its partials, the estimate editor and the money document pages gated its
// submit on the NATIVE window.confirm (`onsubmit="return window.confirm(...)"`). Where the native
// dialog is suppressed or auto-dismissed (embedded/webview contexts, the board dialog), the submit
// cancels with zero feedback — the button looks dead and nothing is recorded. The fix migrates
// these forms to the in-page [data-rh-confirm] dialog (public/rh-primitives.js), the pattern the
// codebase already uses elsewhere. These tests pin: (1) the rendered job page carries NO
// window.confirm gate and DOES carry data-rh-confirm on the destructive forms; (2) the actions
// behind the two highest-stakes buttons (portal Turn off — a live customer link, and Remove
// checklist) work end to end over HTTP; (3) archived jobs list + restore (bulk Archive was
// one-way, C20).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');
const portal = await import('../src/field/portal.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, projectId: p.insertId, scope, browser };
}
const postJob = (browser, projectId, payload) => browser.post('/field/job', { project: projectId, ...payload });

test('the rendered job page has no window.confirm gate left and carries data-rh-confirm on its destructive forms', async () => {
  const { projectId, scope, browser } = await scopeFor('deadbtn@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Dead Btn' });
  await field.addChecklistToJob(scope, { job_id: job.id, name: 'Roof steps', items: 'Tear off' });
  await portal.createPortalLink(scope, { job_id: job.id });
  const page = await browser.get(`/field/job?project=${projectId}&job=${job.id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('window.confirm'), 'no native-confirm gate anywhere on the job page');
  assert.match(page.body, /data-rh-confirm="Turn off the customer portal link\?"/);
  assert.match(page.body, /data-rh-confirm="Move this job to the trash\?/);
  const checklists = await browser.get(`/field/job?project=${projectId}&job=${job.id}&tab=checklists`);
  assert.equal(checklists.statusCode, 200);
  assert.ok(!checklists.body.includes('window.confirm'), 'no native-confirm gate on the checklists tab');
  assert.match(checklists.body, /data-rh-confirm="Remove this whole checklist\? The Job Log keeps its progress\."/);
});

test('portal Turn off works end to end: create a link, revoke it, the link is dead', async () => {
  const { projectId, scope, browser } = await scopeFor('portal@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Portal Job' });
  const created = await postJob(browser, projectId, { action: 'portal-create', job_id: job.id });
  assert.ok([200, 302].includes(created.statusCode), `portal-create ${created.statusCode}`);
  const live = await one('SELECT COUNT(*) AS n FROM field_portal_links WHERE job_id=? AND revoked_at IS NULL', [job.id]);
  assert.equal(Number(live.n), 1, 'link live after create');
  const revoked = await postJob(browser, projectId, { action: 'portal-revoke', job_id: job.id });
  assert.ok([200, 302].includes(revoked.statusCode), `portal-revoke ${revoked.statusCode}: ${revoked.body.slice(0, 120)}`);
  const after = await one('SELECT COUNT(*) AS n FROM field_portal_links WHERE job_id=? AND revoked_at IS NULL', [job.id]);
  assert.equal(Number(after.n), 0, 'no live link after Turn off');
});

test('Remove checklist works end to end over HTTP', async () => {
  const { projectId, scope, browser } = await scopeFor('checklist@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Checklist Job' });
  await field.addChecklistToJob(scope, { job_id: job.id, name: 'Steps', items: 'One' });
  const before = await field.checklistsForJob(scope, job.id);
  assert.equal(before.length, 1);
  const res = await postJob(browser, projectId, { action: 'remove-checklist', job_id: job.id, checklist_id: before[0].id });
  assert.ok([200, 302].includes(res.statusCode), `remove-checklist ${res.statusCode}: ${res.body.slice(0, 120)}`);
  const afterList = await field.checklistsForJob(scope, job.id);
  assert.equal(afterList.length, 0, 'checklist removed');
});

test('archived jobs: listArchived shows them, unarchiveJob restores to the board, the Archived page renders + restores over HTTP', async () => {
  const { projectId, scope, browser } = await scopeFor('archived@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Archive Round Trip' });
  await field.archiveJob(scope, { job_id: job.id });
  const listed = await org.listArchived(scope);
  assert.deepEqual(listed.map(j => Number(j.id)), [Number(job.id)]);
  assert.equal((await field.listJobs(scope, {})).length, 0, 'archived job is off the board list');

  const page = await browser.get(`/field/archived?project=${projectId}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Archive Round Trip/);
  assert.match(page.body, /action" value="unarchive"|name="action" value="unarchive"/);

  const res = await browser.post('/field/archived', { project: projectId, action: 'unarchive', job_id: job.id });
  assert.ok([200, 302].includes(res.statusCode), `unarchive POST ${res.statusCode}: ${res.body.slice(0, 120)}`);
  assert.equal((await org.listArchived(scope)).length, 0, 'archive empty after restore');
  assert.equal((await field.listJobs(scope, {})).length, 1, 'job back on the board list');
  await assert.rejects(org.unarchiveJob(scope, { job_id: job.id }), /not archived/, 'double restore refuses');
});

test('the estimate editor and the invoice document page carry data-rh-confirm, not window.confirm, on delete/void', async () => {
  const { projectId, scope, browser } = await scopeFor('docs@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Doc Job' });
  const estimating = await import('../src/field/estimating.js');
  const e = await estimating.createEstimate(scope, { job_id: job.id, name: 'Draft estimate', kind: 'structure' });
  const editor = await browser.get(`/field/estimate?project=${projectId}&id=${e.id}&tab=estimate`);
  assert.equal(editor.statusCode, 200, editor.body.slice(0, 160));
  assert.ok(!editor.body.includes('window.confirm'), 'no native-confirm gate on the estimate editor');
  assert.match(editor.body, /data-rh-confirm="Delete this estimate with all its areas and lines\? This cannot be undone\."/);

  const crm = await import('../src/crm/store.js');
  const pay = await import('../src/crm/payments.js');
  const contact = await crm.createContactTx(scope, { name: 'Doc Customer' });
  const inv = await pay.createDocument(scope, { kind: 'invoice', contact_id: contact.id });
  const doc = await browser.get(`/crm/payments?project=${projectId}&doc=${inv.id ?? inv}`);
  assert.equal(doc.statusCode, 200, doc.body.slice(0, 160));
  assert.ok(!doc.body.includes('window.confirm'), 'no native-confirm gate on the invoice page');
  assert.match(doc.body, /data-rh-confirm="Void this invoice\? It stays on file at zero\."/);
  assert.match(doc.body, /data-rh-confirm="Delete this invoice\? This cannot be undone\."/);
});
