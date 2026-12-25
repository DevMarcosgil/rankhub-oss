// Dec 20, 2026 lane (Quick View notes + trash + change customer):
//  - Item 3 regression: the field dialog/full-page Move to trash died two ways — the origin check
//    refused every POST made on the app's second domain (403 origin_invalid, raw JSON in the frame),
//    and the confirm depended on native window.confirm (silently canceled where dialogs are
//    suppressed). Tests pin: same-host Origin accepted, foreign Origin refused, and the job page's
//    trash/archive forms use the in-page data-rh-confirm, not window.confirm.
//  - Item 1: the Quick View (peek) renders its note composer / trash / change-customer / move
//    controls only for editors, and a note saved through the job page's add-note action (the exact
//    request the composer sends) lands in the job's field_log notes and in the peek's latest 3.
//  - Item 2: Trash auto-delete — listTrash carries auto_delete_at = deleted_at + 30 days, and
//    purgeExpiredTrash permanently deletes only jobs at/past their own date, through purgeJob.
//  - Item 5: field.changeCustomer — reassign persists, the Job Log entry is written, same person is
//    refused, an empty target is refused, a new contact keeps its address, the job code is stable.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');
const { renderPeek } = await import('../public/field-peek.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, projectId: p.insertId, userId, scope, browser };
}

test('item 3: trash POST from the app\'s other domain (Origin = request Host, not APP_URL) succeeds; a foreign Origin is refused', async () => {
  const { projectId, scope, browser } = await scopeFor('origin@example.com');
  const j1 = await field.createJobTx(scope, { customer_name: 'Domain One' });
  const j2 = await field.createJobTx(scope, { customer_name: 'Domain Two' });
  const j3 = await field.createJobTx(scope, { customer_name: 'Foreign' });
  const trash = (jobId, origin) => browser.post('/field/job', { project: projectId, action: 'trash', job_id: jobId, tab: 'overview' }, { origin });

  // Control: Origin matches APP_URL (http://localhost:3000 in tests).
  const control = await trash(j1.id, 'http://localhost:3000');
  assert.notEqual(control.statusCode, 403);
  assert.ok((await field.readJob(scope, j1.id)).job.deleted_at, 'control trash landed');

  // The bug: the app is also served from a second domain; that Origin is the request's own Host
  // (inject's host is localhost:80) while APP_URL names localhost:3000. Before the fix this was
  // 403 origin_invalid and the job stayed on the board with no visible error.
  const second = await trash(j2.id, 'http://localhost:80');
  assert.notEqual(second.statusCode, 403, `second-domain trash must not 403 (got ${second.statusCode}: ${second.body})`);
  assert.ok((await field.readJob(scope, j2.id)).job.deleted_at, 'second-domain trash landed');

  // A genuinely foreign Origin is still refused, and the job is untouched.
  const foreign = await trash(j3.id, 'https://evil.example');
  assert.equal(foreign.statusCode, 403);
  assert.match(foreign.body, /origin_invalid/);
  assert.equal((await field.readJob(scope, j3.id)).job.deleted_at, null);
});

test('item 3: the job page trash/archive forms confirm in-page (data-rh-confirm), never via window.confirm', async () => {
  const { projectId, scope, browser } = await scopeFor('confirm@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Confirm Test' });
  const page = await browser.get(`/field/job?project=${projectId}&job=${job.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-rh-confirm="Move this job to the trash\?/);
  assert.match(page.body, /data-rh-confirm="Archive this job\?/);
  assert.ok(!page.body.includes("window.confirm('Move this job to the trash"), 'trash form must not depend on window.confirm');
  assert.ok(!page.body.includes("window.confirm('Archive this job"), 'archive form must not depend on window.confirm');
});

test('item 1: peek renders composer + trash + change customer + move for an editor; a saved note shows in the peek latest notes', async () => {
  const { projectId, scope, browser } = await scopeFor('peek@example.com');
  const job = await field.createJobTx(scope, { customer_name: 'Peek Person' });
  const href = `/field/job?project=${projectId}&job=${job.id}`;
  const vm = (await browser.get(`${href}&format=json`)).json();
  const html = renderPeek(vm, href);
  assert.match(html, /data-peek-note/);
  assert.match(html, /Start a note with "Muse:" and Muse will act on it\./);
  assert.match(html, /data-peek-trash/);
  assert.match(html, /data-peek-customer/);
  assert.match(html, /data-peek-move/);
  assert.match(html, /View all notes/);

  // The exact request the composer sends (same /field/job add-note action as the job page).
  const saved = await browser.post('/field/job?format=json', { project: projectId, action: 'add-note', job_id: job.id, tab: 'log', said: 'Muse: check the gutters' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.ok(!saved.json().error, 'note save carries no error');
  const rec = await field.readJob(scope, job.id);
  assert.ok(rec.log.some(l => l.kind === 'note' && l.said === 'Muse: check the gutters'), 'note is in the job log notes');

  const vm2 = (await browser.get(`${href}&format=json`)).json();
  assert.match(renderPeek(vm2, href), /Muse: check the gutters/, 'peek latest notes include the saved note');

  // A role without jobs.edit gets none of the write controls.
  const ro = JSON.parse(JSON.stringify(vm2));
  ro.extra.perms.jobs_edit = false;
  const roHtml = renderPeek(ro, href);
  assert.ok(!roHtml.includes('peek-note-form'), 'no composer without jobs.edit');
  assert.ok(!roHtml.includes('data-peek-trash'), 'no trash without jobs.edit');
  assert.ok(!roHtml.includes('data-peek-customer data-project'), 'no change customer without jobs.edit');
  assert.ok(!roHtml.includes('data-peek-move'), 'no status move without jobs.edit');
});

test('item 2: auto-delete date is trash date + 30 days, and the sweep purges only jobs past their date', async () => {
  const { scope } = await scopeFor('sweep@example.com');
  assert.equal(org.autoDeleteAt(null), null);
  const d = org.autoDeleteAt('2026-11-20T10:00:00.000Z');
  assert.equal(d.toISOString(), '2026-12-20T10:00:00.000Z');

  const old = await field.createJobTx(scope, { customer_name: 'Old Trash' });
  const fresh = await field.createJobTx(scope, { customer_name: 'Fresh Trash' });
  await org.trashJob(scope, { job_id: old.id });
  await org.trashJob(scope, { job_id: fresh.id });
  // Old job went in 31 days ago; the fresh one today.
  await q('UPDATE field_jobs SET deleted_at = DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE id=?', [old.id]);

  const trash = await org.listTrash(scope);
  const oldRow = trash.find(r => Number(r.id) === Number(old.id));
  const freshRow = trash.find(r => Number(r.id) === Number(fresh.id));
  assert.ok(oldRow.auto_delete_at, 'trash list carries the auto-delete date');
  assert.ok(Math.abs(new Date(oldRow.auto_delete_at) - (new Date(oldRow.deleted_at).getTime() + 30 * 86400000)) < 2000, 'auto_delete_at = deleted_at + 30d');
  assert.ok(new Date(freshRow.auto_delete_at) > new Date(), 'fresh trash deletes in the future');

  const out = await org.purgeExpiredTrash({ now: new Date() });
  assert.equal(out.purged, 1, JSON.stringify(out));
  assert.equal(await one('SELECT id FROM field_jobs WHERE id=?', [old.id]), null, 'expired job is permanently gone');
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [fresh.id]), 'fresh trash survives the sweep');
  // A second pass finds nothing new to do.
  const again = await org.purgeExpiredTrash({ now: new Date() });
  assert.equal(again.purged, 0);
});

test('item 5: change customer persists, writes the audit note, refuses same person and empty target, keeps the job code', async () => {
  const { scope } = await scopeFor('change@example.com');
  const crm = await import('../src/crm/store.js');
  const actual = await crm.createContactTx(scope, { name: 'Real Client', email: 'client@example.com', phone: '5550111' });
  const job = await field.createJobTx(scope, { customer_name: 'Adam Sub' });
  const before = await field.readJob(scope, job.id);
  assert.equal(before.job.customer_name, 'Adam Sub');

  const updated = await field.changeCustomer(scope, { job_id: job.id, revision: before.job.revision, contact_id: actual.id });
  assert.equal(Number(updated.contact_id), Number(actual.id));
  const after = await field.readJob(scope, job.id);
  assert.equal(after.job.customer_name, 'Real Client', 'the new customer shows on re-read (board/detail source)');
  assert.equal(after.job.job_code, before.job.job_code, 'job code is a stable ref');
  const note = after.log.find(l => /Customer: Adam Sub → Real Client/.test(l.said || ''));
  assert.ok(note, 'the existing Job Log entry records the change (Customer: A → B)');

  // Same person again: refused, visibly (409), not a silent no-op.
  await assert.rejects(
    field.changeCustomer(scope, { job_id: job.id, revision: after.job.revision, contact_id: actual.id }),
    (e) => e.statusCode === 409 && /already this job's customer/.test(e.message),
  );
  // No target at all: refused.
  await assert.rejects(
    field.changeCustomer(scope, { job_id: job.id, revision: after.job.revision }),
    (e) => e.statusCode === 400,
  );
  // A brand-new customer created inline keeps the typed address.
  const made = await field.changeCustomer(scope, { job_id: job.id, revision: after.job.revision, customer_name: 'New Person', customer_phone: '5550122', customer_email: 'new@example.com', customer_address: '9 Oak Ln, Lexington, KY' });
  const contact = await one('SELECT * FROM crm_contacts WHERE id=?', [made.contact_id]);
  assert.equal(contact.name, 'New Person');
  assert.equal(contact.address_line1, '9 Oak Ln, Lexington, KY');
  const final = await field.readJob(scope, job.id);
  assert.equal(final.job.customer_name, 'New Person');
  assert.equal(final.job.job_code, before.job.job_code);
});
