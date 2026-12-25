// test/crm.contacts-w11.test.js — GoHighLevel parity W1.1: the contacts list, the contact page and tags (migration 339).
// Rows: GHL-083, 087, 127; F-062, F-088; GHLD-01, 02, 04, 05; D-A1-001, 002, 003, 004, 012, 037, 039, 040, 041, 043, 045, 049, 050, 051, 066.
// Every new read and write is also checked from another workspace, from another project of the same workspace, and as a login that may not.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.contacts-w11.test.js. All names, numbers and emails are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const tt = await import('../src/crm/time-triggers.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w11') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w11-${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const t = { b, userId, workspaceId, projectId, scope };
  t.url = (path = 'contacts', extra = '') => `/crm/${path}?format=json&project=${projectId}${extra}`;
  t.get = async (path, extra) => { const r = await b.get(t.url(path, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  t.act = (path, body, extra) => b.post(t.url(path, extra), body);
  t.must = async (path, body, extra) => { const r = await t.act(path, body, extra); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  t.list = async (extra = '') => (await t.get('contacts', extra)).extra;
  t.names = async (extra = '') => (await t.list(extra)).contacts.map((c) => c.name);
  t.page = async (extra = '') => { const r = await b.get(`/crm/contacts?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  return t;
}
async function member(t, { role = 'member', name = 'Morgan Member' } = {}) {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  const m = { id, b, url: t.url, workspaceId: t.workspaceId, projectId: t.projectId };
  m.act = (path, body, extra) => b.post(t.url(path, extra), body);
  m.get = async (path, extra) => b.get(t.url(path, extra));
  return m;
}
const mk = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, ...extra });
const row = async (id) => (await q('SELECT * FROM crm_contacts WHERE id=?', [id]))[0];
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const day = (n = 0) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const yearsAgo = (n) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - n); d.setUTCDate(d.getUTCDate() - 3); return d.toISOString().slice(0, 10); };

// ---------- schema ----------
test('migration 339: birthday and owner are nullable and every contact starts with neither; the new tables exist', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_contacts' AND column_name IN ('birthday','owner_id')");
  assert.equal(cols.length, 2); for (const c of cols) assert.equal(c.n, 'YES');
  const t = await workspace(); const c = await mk(t, 'Casey Plain');
  const r = await row(c.id); assert.equal(r.birthday, null); assert.equal(r.owner_id, null);
  for (const name of ['crm_contact_photos', 'crm_contact_config', 'crm_dup_rejects', 'crm_tags']) assert.equal((await q('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [name]))[0].n, 1, name);
});

// ---------- birthday, owner, other emails and phones (GHLD-04, D-A1-066, GHL-087, D-A1-004, D-A1-050) ----------
test('a contact has a birthday, its own owner, other emails and other phones; the deal owner is a different thing', async () => {
  const t = await workspace(); const m = await member(t);
  const made = await t.must('contacts', { action: 'create', name: 'Pat Planner', email: 'pat@example.com', phone: '859-555-0100', birthday: '1984-06-15', owner_id: String(m.id), extra_email: ['pat.home@example.com', 'PAT.work@example.com', ''], extra_phone: ['859-555-0111', ''], extra_phone_label: ['Home', ''] });
  const r = await row(made.id);
  assert.equal(r.birthday.toISOString().slice(0, 10), '1984-06-15'); assert.equal(r.owner_id, m.id);
  assert.deepEqual(JSON.parse(r.extra_emails), ['pat.home@example.com', 'pat.work@example.com']);
  assert.deepEqual(JSON.parse(r.extra_phones), [{ label: 'Home', value: '859-555-0111' }]);
  // the contact page shows them
  const page = await t.page(`&contact=${made.id}`);
  assert.match(page, /value="1984-06-15"/); assert.match(page, /pat\.home@example\.com/); assert.match(page, /859-555-0111/);
  assert.match(page, new RegExp(`<option value="${m.id}" selected>`), 'the owner is picked');
  // update: a new owner, a cleared birthday, a removed other email; fields not sent stay
  const upd = await t.must('contacts', { action: 'update', contact_id: made.id, revision: r.revision, birthday: '', owner_id: '', extra_email: ['pat.home@example.com'], extra_phone: ['859-555-0111'], extra_phone_label: ['Home'] });
  const r2 = await row(made.id);
  assert.equal(r2.birthday, null); assert.equal(r2.owner_id, null); assert.deepEqual(JSON.parse(r2.extra_emails), ['pat.home@example.com']); assert.equal(r2.name, 'Pat Planner'); assert.equal(upd.revision, r.revision + 1);
  // a deal's owner stays its own: setting the contact owner does not touch the deal
  const stages = (await crm.readPipeline(t.scope)).stages;
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: made.id, stage_id: stages[0].id, title: 'Roof', amount_cents: 1000 });
  await t.must('contacts', { action: 'update', contact_id: made.id, revision: r2.revision, owner_id: String(m.id) });
  assert.equal((await q('SELECT assignee_id FROM crm_opportunities WHERE id=?', [deal.id]))[0].assignee_id, null);
  // checks
  const rev = (await row(made.id)).revision;
  assert.equal((await t.act('contacts', { action: 'update', contact_id: made.id, revision: rev, birthday: '1984-02-31' })).statusCode, 400);
  assert.equal((await t.act('contacts', { action: 'update', contact_id: made.id, revision: rev, birthday: '2999-01-01' })).statusCode, 400);
  assert.equal((await t.act('contacts', { action: 'update', contact_id: made.id, revision: rev, extra_email: ['not-an-email'] })).statusCode, 400);
  assert.equal((await t.act('contacts', { action: 'update', contact_id: made.id, revision: rev, extra_phone: ['12'] })).statusCode, 400);
  assert.equal((await t.act('contacts', { action: 'update', contact_id: made.id, revision: rev, owner_id: '99999999' })).statusCode, 400, 'an owner who is not in the workspace');
});

test('an owner or another email that belongs to another workspace or another contact is refused, and nothing changes', async () => {
  const a = await workspace(); const b = await workspace();
  const foreign = Number((await q('SELECT id FROM users WHERE workspace_id=? LIMIT 1', [b.workspaceId]))[0].id);
  const ca = await mk(a, 'Ann Alpha'); const cb = await mk(a, 'Bob Beta', { phone: '859-555-0200' });
  assert.equal((await a.act('contacts', { action: 'update', contact_id: ca.id, revision: ca.revision, owner_id: String(foreign) })).statusCode, 400);
  assert.equal((await row(ca.id)).owner_id, null);
  assert.equal((await a.act('contacts', { action: 'update', contact_id: ca.id, revision: ca.revision, extra_email: ['bob.beta@example.com'] })).statusCode, 409, "another contact's main email");
  await a.must('contacts', { action: 'update', contact_id: cb.id, revision: cb.revision, extra_email: ['shared@example.com'] });
  const cur = await row(ca.id);
  assert.equal((await a.act('contacts', { action: 'update', contact_id: ca.id, revision: cur.revision, extra_email: ['shared@example.com'] })).statusCode, 409, "another contact's other email");
  assert.equal((await row(ca.id)).extra_emails, null);
  // another workspace cannot reach the contact at all
  assert.equal((await b.act('contacts', { action: 'update', contact_id: ca.id, revision: cur.revision, birthday: '1990-01-01' })).statusCode, 404);
  assert.equal((await b.act('contacts', { action: 'save-extras', contact_id: ca.id, extra_email: ['x@example.com'] })).statusCode, 404);
  assert.equal((await row(ca.id)).birthday, null);
});

test('Make main swaps the main email with one of the other emails; the old main email is kept as an other email', async () => {
  const t = await workspace();
  const c = await t.must('contacts', { action: 'create', name: 'Dana Duo', email: 'dana.old@rankhub-fixtures.com', extra_email: ['dana.new@rankhub-fixtures.com'] });
  await t.must('contacts', { action: 'save-extras', contact_id: c.id, primary_email: 'dana.new@rankhub-fixtures.com', extra_email: ['dana.new@rankhub-fixtures.com'] });
  const r = await row(c.id);
  assert.equal(r.email, 'dana.new@rankhub-fixtures.com'); assert.deepEqual(JSON.parse(r.extra_emails), ['dana.old@rankhub-fixtures.com']);
  assert.equal((await t.act('contacts', { action: 'save-extras', contact_id: c.id, primary_email: 'stranger@rankhub-fixtures.com' })).statusCode, 400, 'only one of the other emails can become the main one');
  assert.equal((await row(c.id)).email, 'dana.new@rankhub-fixtures.com');
});

test('the GoHighLevel shape carries dateOfBirth, assignedTo and the other emails and phones, on read, create and update', async () => {
  const t = await workspace(); const m = await member(t);
  const c = await mk(t, 'Gil Shape');
  await t.must('contacts', { action: 'update', contact_id: c.id, revision: c.revision, birthday: '1975-03-09', owner_id: String(m.id), extra_email: ['gil.2@example.com'], extra_phone: ['859-555-0150'] });
  const { contactOut } = await import('../src/api/ghl.js');
  const out = contactOut({ ...(await crm.readContact(t.scope, c.id)) }, t.projectId);
  assert.equal(out.dateOfBirth, '1975-03-09'); assert.equal(out.assignedTo, String(m.id));
  assert.deepEqual(out.additionalEmails, ['gil.2@example.com']); assert.deepEqual(out.additionalPhones, ['859-555-0150']);
  const bare = contactOut({ ...(await crm.readContact(t.scope, (await mk(t, 'Nil Bare')).id)) }, t.projectId);
  assert.equal(bare.dateOfBirth, null); assert.equal(bare.assignedTo, null); assert.deepEqual(bare.additionalEmails, []);
});

test('the built-in birthday feeds the Birthday Reminder trigger, once, for its own workspace only', async () => {
  const a = await workspace(); const b = await workspace();
  const pat = await mk(a, 'Pat Birthday'); const other = await mk(b, 'Ann Other');
  await a.must('contacts', { action: 'update', contact_id: pat.id, revision: pat.revision, birthday: '1990-10-19' });
  await b.must('contacts', { action: 'update', contact_id: other.id, revision: other.revision, birthday: '1990-10-19' });
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Happy birthday' });
  const saved = await a.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'birthday_reminder', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'Call' } }] }) });
  assert.equal(saved.statusCode, 200, saved.body);
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const first = await tt.runTimeTriggers({ now: new Date('2026-10-19T15:00:00Z') });
  assert.equal(first.emitted, 1, 'only workspace A has a workflow on the trigger');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-19T18:00:00Z') })).emitted, 0, 'not twice on one day');
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  const runs = await q('SELECT contact_id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  assert.deepEqual(runs.map((r) => Number(r.contact_id)), [Number(pat.id)]);
});

// ---------- profile picture (GHLD-05) ----------
test('a picture is stored small and checked, served only to its own workspace and project, shown in the list, and removable', async () => {
  const a = await workspace(); const b = await workspace();
  const c = await mk(a, 'Pic Person');
  assert.equal((await a.b.get(`/crm/contact-photo/${c.id}?project=${a.projectId}`)).statusCode, 404, 'no picture yet');
  await a.must('contacts', { action: 'save-extras', contact_id: c.id, photo_data: PNG });
  const got = await a.b.get(`/crm/contact-photo/${c.id}?project=${a.projectId}`);
  assert.equal(got.statusCode, 200); assert.equal(got.headers['content-type'], 'image/png'); assert.equal(got.headers['x-content-type-options'], 'nosniff');
  assert.match(got.headers['content-security-policy'], /default-src 'none'/);
  assert.equal((await b.b.get(`/crm/contact-photo/${c.id}?project=${b.projectId}`)).statusCode, 404, 'another workspace');
  const second = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-w11.example'])).insertId);
  assert.equal((await a.b.get(`/crm/contact-photo/${c.id}?project=${second}`)).statusCode, 404, 'another project of the same workspace');
  assert.equal((await createBrowser(app).get(`/crm/contact-photo/${c.id}?project=${a.projectId}`)).statusCode === 200, false, 'signed out');
  assert.ok(Number((await a.list()).contacts.find((x) => x.id === c.id).has_photo), 'the list knows it has a picture');
  assert.match(await a.page(), new RegExp(`/crm/contact-photo/${c.id}\\?project=${a.projectId}`));
  // bad pictures are refused and the stored one stays
  for (const bad of ['data:image/svg+xml;base64,PHN2Zy8+', `data:image/jpeg;base64,${Buffer.from('<script>x</script>').toString('base64')}`, 'https://example.com/me.png']) {
    assert.equal((await a.act('contacts', { action: 'save-extras', contact_id: c.id, photo_data: bad })).statusCode, 400);
  }
  assert.equal((await a.b.get(`/crm/contact-photo/${c.id}?project=${a.projectId}`)).statusCode, 200);
  // another workspace cannot set or remove it
  assert.equal((await b.act('contacts', { action: 'save-extras', contact_id: c.id, remove_photo: '1' })).statusCode, 404);
  assert.equal((await a.b.get(`/crm/contact-photo/${c.id}?project=${a.projectId}`)).statusCode, 200);
  await a.must('contacts', { action: 'save-extras', contact_id: c.id, remove_photo: '1' });
  assert.equal((await a.b.get(`/crm/contact-photo/${c.id}?project=${a.projectId}`)).statusCode, 404);
});

// ---------- CSV: other emails, other phones, birthday (D-A1-050) ----------
test('CSV import reads extra_emails, extra_phones and birthday; export with extra=1 writes them back; the plain export header is unchanged', async () => {
  const t = await workspace();
  const csv = 'name,email,phone,company,extra_emails,extra_phones,birthday\nAnn Import,ann@rankhub-fixtures.com,859-555-0101,Acme,ann.home@rankhub-fixtures.com;ann.work@rankhub-fixtures.com,859-555-0102;859-555-0103,1980-05-05\nBad Date,bad@rankhub-fixtures.com,,,,,31/12/1980\n';
  const prev = await t.must('contacts', { action: 'import-preview', csv });
  assert.equal(prev.counts.create, 1); assert.equal(prev.counts.rejected, 1);
  await t.must('contacts', { action: 'import-apply', batch_id: prev.id, confirm: '1' });
  const c = (await q("SELECT * FROM crm_contacts WHERE email='ann@rankhub-fixtures.com'"))[0];
  assert.deepEqual(JSON.parse(c.extra_emails), ['ann.home@rankhub-fixtures.com', 'ann.work@rankhub-fixtures.com']);
  assert.equal(JSON.parse(c.extra_phones).length, 2); assert.equal(c.birthday.toISOString().slice(0, 10), '1980-05-05');
  const plain = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}`);
  assert.equal(plain.body.split('\r\n')[0], 'name,email,phone,company,created_at,status');
  const full = await t.b.get(`/crm/export/contacts.csv?project=${t.projectId}&extra=1`);
  const lines = full.body.split('\r\n');
  assert.equal(lines[0], 'name,email,phone,company,created_at,status,birthday,extra_emails,extra_phones');
  assert.match(lines[1], /1980-05-05","ann\.home@rankhub-fixtures\.com;ann\.work@rankhub-fixtures\.com","859-555-0102;859-555-0103"/);
  // an import row whose email is another contact's other email is a duplicate, not a new contact
  const again = await t.must('contacts', { action: 'import-preview', csv: 'name,email\nAnn Again,ann.home@rankhub-fixtures.com\n' });
  assert.equal(again.counts.duplicate, 1);
  // another workspace's export never carries these
  const o = await workspace();
  assert.ok(!(await o.b.get(`/crm/export/contacts.csv?project=${o.projectId}&extra=1`)).body.includes('ann.home'));
});

// ---------- merge (GHL-083, D-A1-050, D-A1-051) ----------
test('merge more than two contacts at once: tags, notes and deals move, and every email and phone number survives', async () => {
  const t = await workspace();
  const a = await mk(t, 'Max One', { phone: '859-555-0001' }); const b = await mk(t, 'Max Two', { phone: '859-555-0002' }); const c = await mk(t, 'Max Three', { phone: '859-555-0003' });
  await t.must('contacts', { action: 'update', contact_id: b.id, revision: b.revision, extra_email: ['max.alt@example.com'], extra_phone: ['859-555-0022'], birthday: '1970-01-02' });
  await crm.setTags(t.scope, { contact_id: b.id, tags: ['from-b'] }); await crm.setTags(t.scope, { contact_id: c.id, tags: ['from-c'] });
  await crm.addNote(t.scope, { contact_id: c.id, body: 'note on three' });
  const stages = (await crm.readPipeline(t.scope)).stages;
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: b.id, stage_id: stages[0].id, title: 'Roof', amount_cents: 1000 });
  const r = await t.must('contacts', { action: 'merge', keep_id: a.id, merge_ids: [String(b.id), String(c.id)] });
  assert.deepEqual(r.merged_ids.map(Number).sort(), [Number(b.id), Number(c.id)].sort());
  const kept = await row(a.id);
  assert.equal(kept.email, 'max.one@example.com');
  assert.deepEqual(JSON.parse(kept.extra_emails).sort(), ['max.alt@example.com', 'max.three@example.com', 'max.two@example.com']);
  assert.deepEqual(JSON.parse(kept.extra_phones).map((x) => x.value).sort(), ['859-555-0002', '859-555-0003', '859-555-0022']);
  assert.equal(kept.birthday.toISOString().slice(0, 10), '1970-01-02', 'a blank on the kept contact fills from the others');
  assert.deepEqual((await crm.readContact(t.scope, a.id)).tags.sort(), ['from-b', 'from-c']);
  assert.equal((await q('SELECT contact_id FROM crm_opportunities WHERE id=?', [deal.id]))[0].contact_id, a.id);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [a.id]))[0].n, 1);
  for (const id of [b.id, c.id]) { const d = await row(id); assert.equal(d.merged_into_id, a.id); assert.equal(d.email, null); assert.ok(d.archived_at); }
  // the merged contact's addresses now find the kept contact in the duplicate finder and a workflow
  const dupes = (await t.list('&tab=bulk')).duplicates; assert.equal(dupes.length, 0);
});

test('merge: the review picks the winning value per field, and a pick must come from a contact in the merge', async () => {
  const t = await workspace();
  const a = await mk(t, 'Lee Keep', { phone: '859-555-1000', company: 'Keep Co' }); const b = await mk(t, 'Lee Other', { phone: '859-555-2000', company: 'Other Co' });
  const cmp = (await t.list(`&tab=bulk&compare=${a.id},${b.id}`)).compare;
  const company = cmp.fields.find((f) => f.field === 'company'); assert.equal(company.conflict, true); assert.deepEqual(company.values.map((v) => v.value), ['Keep Co', 'Other Co']);
  assert.equal(cmp.fields.find((f) => f.field === 'source').conflict, false);
  const outsider = await mk(t, 'Not In Merge');
  assert.equal((await t.act('contacts', { action: 'merge', keep_id: a.id, merge_ids: [String(b.id)], pick_company: String(outsider.id) })).statusCode, 400);
  assert.equal((await row(b.id)).merged_into_id, null, 'nothing merged');
  await t.must('contacts', { action: 'merge', keep_id: a.id, merge_ids: [String(b.id)], pick_company: String(b.id), pick_phone: String(b.id) });
  const k = await row(a.id); assert.equal(k.company, 'Other Co'); assert.equal(k.phone, '859-555-2000');
  assert.ok(JSON.parse(k.extra_phones).some((x) => x.value === '859-555-1000'), 'the phone that lost the pick is kept as an other phone');
  assert.equal(k.name, 'Lee Keep');
});

test('merge and the duplicate rules are owner/admin only, and stay inside the workspace and project', async () => {
  const a = await workspace(); const b = await workspace(); const m = await member(a);
  const x = await mk(a, 'Pair X'); const y = await mk(a, 'Pair Y'); const z = await mk(b, 'Pair Z');
  assert.equal((await m.act('contacts', { action: 'merge', keep_id: x.id, merge_ids: [String(y.id)] })).statusCode, 403);
  assert.equal((await m.act('contacts', { action: 'reject-duplicate', contact_id: x.id, other_id: y.id })).statusCode, 403);
  assert.equal((await m.act('contacts', { action: 'save-contact-config', dup_block: '1' })).statusCode, 403);
  assert.equal((await a.act('contacts', { action: 'merge', keep_id: x.id, merge_ids: [String(z.id)] })).statusCode, 404, "a contact of another workspace");
  assert.equal((await b.act('contacts', { action: 'merge', keep_id: z.id, merge_ids: [String(x.id)] })).statusCode, 404);
  assert.equal((await a.act('contacts', { action: 'reject-duplicate', contact_id: x.id, other_id: z.id })).statusCode, 404);
  const second = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second2-w11.example'])).insertId);
  const s2 = await crm.createContactTx({ ...a.scope, projectId: second }, { name: 'Other Project', email: 'op@example.com' });
  assert.equal((await a.act('contacts', { action: 'merge', keep_id: x.id, merge_ids: [String(s2.id)] })).statusCode, 404, 'a contact of another project');
  assert.equal((await a.act('contacts', { action: 'merge', keep_id: x.id, merge_ids: [String(x.id)] })).statusCode, 400);
  assert.equal((await row(y.id)).merged_into_id, null);
});

// ---------- duplicate rules (D-A1-012, D-A1-051) ----------
test('the duplicate finder follows the project rules; a pair marked "not a duplicate" leaves the list and can come back', async () => {
  const t = await workspace();
  const a = await mk(t, 'Rita One', { phone: '859-555-3000' }); const b = await mk(t, 'Rita Two', { phone: '(859) 555-3000' });
  const e1 = await mk(t, 'Sam Mail'); const e2 = await mk(t, 'Sam Other');
  // an address one contact lists as an other email while it is another contact's main email (the GoHighLevel import can leave that behind)
  await q('UPDATE crm_contacts SET extra_emails=? WHERE id=?', [JSON.stringify(['sam.mail@example.com']), e2.id]);
  const groups = async () => (await t.list('&tab=bulk')).duplicates.map((g) => g.contacts.map((c) => c.name).sort().join('+'));
  assert.deepEqual(await groups(), ['Rita One+Rita Two'], 'the default rules are phone, and name with company');
  await t.must('contacts', { action: 'save-contact-config', dup_fields: ['email', 'phone'], dup_block: '0' });
  assert.deepEqual((await groups()).sort(), ['Rita One+Rita Two', 'Sam Mail+Sam Other'], 'an other email matches a main email');
  await t.must('contacts', { action: 'save-contact-config', dup_fields: ['email'] });
  assert.deepEqual(await groups(), ['Sam Mail+Sam Other'], 'phone is no longer a rule');
  await t.must('contacts', { action: 'save-contact-config', dup_fields: ['email', 'phone'] });
  await t.must('contacts', { action: 'reject-duplicate', contact_id: b.id, other_id: a.id });
  assert.deepEqual(await groups(), ['Sam Mail+Sam Other']);
  assert.equal((await t.list('&tab=bulk')).rejected.length, 1);
  await t.must('contacts', { action: 'reject-duplicate', contact_id: a.id, other_id: b.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_dup_rejects')).at(0).n, 1, 'the same pair is stored once');
  await t.must('contacts', { action: 'unreject-duplicate', contact_id: a.id, other_id: b.id });
  assert.deepEqual((await groups()).sort(), ['Rita One+Rita Two', 'Sam Mail+Sam Other']);
  assert.equal((await t.act('contacts', { action: 'save-contact-config', dup_fields: ['fax'] })).statusCode, 400);
  // another workspace's finder is its own
  const o = await workspace(); assert.deepEqual((await o.list('&tab=bulk')).duplicates, []);
});

test('"do not allow duplicates" refuses a typed contact that matches on the rules, but a form still captures the lead', async () => {
  const t = await workspace();
  await mk(t, 'First Phone', { phone: '859-555-4000' });
  assert.equal((await t.act('contacts', { action: 'create', name: 'Twin Phone', phone: '(859) 555-4000' })).statusCode, 200, 'allowed by default');
  await t.must('contacts', { action: 'save-contact-config', dup_fields: ['phone'], dup_block: ['0', '1'] });
  const r = await t.act('contacts', { action: 'create', name: 'Third Phone', phone: '859.555.4000' });
  assert.equal(r.statusCode, 409); assert.match(r.json().error || r.body, /phone number/);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contacts WHERE name='Third Phone'"))[0].n, 0);
  assert.equal((await t.act('contacts', { action: 'create', name: 'Mobile Match', phone_mobile: '859 555 4000' })).statusCode, 409, 'any of the numbers');
  assert.equal((await t.act('contacts', { action: 'create', name: 'Different', phone: '859-555-4999' })).statusCode, 200);
  const other = await workspace();
  assert.equal((await other.act('contacts', { action: 'create', name: 'Elsewhere', phone: '859-555-4000' })).statusCode, 200, 'another workspace has its own rule and its own contacts');
});

// ---------- the list: sort, columns, rows per page (GHLD-01, GHLD-02, F-062) ----------
test('sort by a column header, both ways; an unknown column is ignored; blanks last; the same rows on every page', async () => {
  const t = await workspace();
  for (const [n, city] of [['Carl C', 'Bardstown'], ['Abe A', ''], ['Bea B', 'Richmond']]) await t.must('contacts', { action: 'create', name: n, city });
  assert.deepEqual(await t.names('&sort=name:asc'), ['Abe A', 'Bea B', 'Carl C']);
  assert.deepEqual(await t.names('&sort=name:desc'), ['Carl C', 'Bea B', 'Abe A']);
  assert.deepEqual(await t.names('&sort=city:asc'), ['Carl C', 'Bea B', 'Abe A'], 'the blank city is last');
  assert.deepEqual(await t.names('&sort=city:desc'), ['Bea B', 'Carl C', 'Abe A'], 'and still last the other way');
  assert.deepEqual(await t.names('&sort=nonsense:asc'), await t.names(), 'unknown sort = the default order');
  const page = await t.page('&sort=name:asc');
  assert.match(page, /aria-sort="ascending"/); assert.match(page, /sort=name%3Adesc/, 'the header link flips the direction');
});

test('rows per page and page links: 25, 50, 100, 250 only, and every contact is on exactly one page', async () => {
  const t = await workspace();
  for (let i = 1; i <= 30; i++) await crm.createContactTx(t.scope, { name: `Person ${String(i).padStart(2, '0')}`, email: `p${i}@example.com` });
  const p1 = await t.list('&sort=name:asc&size=25'); assert.equal(p1.contacts.length, 25); assert.equal(p1.paging.pages, 2); assert.equal(p1.paging.page, 1);
  const p2 = await t.list('&sort=name:asc&size=25&page=2'); assert.equal(p2.contacts.length, 5); assert.equal(p2.paging.page, 2);
  const all = [...p1.contacts, ...p2.contacts].map((c) => c.name); assert.equal(new Set(all).size, 30);
  assert.equal((await t.list('&size=50')).contacts.length, 30);
  assert.equal((await t.list('&size=7')).paging.size, 100, 'a size that is not offered is the default');
  const html = await t.page('&sort=name:asc&size=25');
  assert.match(html, /Showing 1-25 of 30/); assert.match(html, /rel="next"/); assert.match(html, /name="size"/);
  assert.match(await t.page('&sort=name:asc&size=25&page=2'), /rel="prev"/);
});

test('each person picks their own list columns and rows per page; nothing leaks to another login or workspace', async () => {
  const a = await workspace(); const b = await workspace(); const m = await member(a);
  await mk(a, 'Col Person');
  assert.deepEqual((await a.list()).userPrefs.list_columns, ['status', 'email', 'phone', 'city', 'company', 'tags', 'source', 'added'], 'today\'s columns by default');
  await a.must('contacts', { action: 'save-list-prefs', list_columns: ['', 'owner', 'birthday', 'deals'], page_size: '25' });
  const mine = await a.list(); assert.deepEqual(mine.userPrefs.list_columns, ['owner', 'birthday', 'deals']); assert.equal(mine.paging.size, 25);
  assert.deepEqual(mine.showCols.map((c) => c.key), ['owner', 'birthday', 'deals']);
  const html = await a.page(); assert.match(html, />Owner</); assert.match(html, />Open deals</); assert.ok(!/<th[^>]*>(<a[^>]*>)?Email/.test(html), 'a hidden column is not drawn');
  const theirs = (await (await m.get('contacts')).json()).extra; assert.equal(theirs.userPrefs.page_size, 100); assert.ok(theirs.userPrefs.list_columns.includes('email'));
  assert.equal((await b.list()).userPrefs.page_size, 100);
  assert.equal((await a.act('contacts', { action: 'save-list-prefs', list_columns: ['ssn'] })).statusCode, 400);
  assert.equal((await a.act('contacts', { action: 'save-list-prefs', page_size: '3' })).statusCode, 400);
  assert.equal((await a.act('contacts', { action: 'save-list-prefs' })).statusCode, 400, 'nothing to save');
  // a member saves their own without touching the owner's
  const r = await m.act('contacts', { action: 'save-list-prefs', list_columns: ['email'] }); assert.equal(r.statusCode, 200);
  assert.deepEqual((await a.list()).userPrefs.list_columns, ['owner', 'birthday', 'deals']);
});

// ---------- filters (D-A1-045, 049, 002, 003) ----------
test('filter by contact type, owner and birth date or age; the workflow step sets the type', async () => {
  const t = await workspace(); const m = await member(t);
  const ann = await mk(t, 'Ann Insured'); const bob = await mk(t, 'Bob Customer'); const cy = await mk(t, 'Cy Senior'); const di = await mk(t, 'Di Young');
  await t.must('contacts', { action: 'save-profile', contact_id: ann.id, contact_type: 'Insurance' });
  await t.must('contacts', { action: 'update', contact_id: bob.id, revision: bob.revision, owner_id: String(m.id) });
  await t.must('contacts', { action: 'update', contact_id: cy.id, revision: cy.revision, birthday: yearsAgo(70) });
  await t.must('contacts', { action: 'update', contact_id: di.id, revision: di.revision, birthday: yearsAgo(25) });
  assert.deepEqual(await t.names('&contact_type=Insurance'), ['Ann Insured']);
  assert.equal((await t.names('&contact_type=Customer')).length, 3, 'no profile row means Customer');
  assert.deepEqual(await t.names(`&owner=${m.id}`), ['Bob Customer']); assert.equal((await t.names('&owner=none')).length, 3);
  const f = (cond) => `&adv_0_0_field=${cond.field}&adv_0_0_op=${cond.op}&adv_0_0_value=${cond.value ?? ''}&adv_0_0_value2=${cond.value2 ?? ''}&adv_0_0_unit=${cond.unit ?? 'days'}`;
  assert.deepEqual(await t.names(f({ field: 'age', op: 'gte', value: 65 })), ['Cy Senior']);
  assert.deepEqual(await t.names(f({ field: 'age', op: 'between', value: 20, value2: 30 })), ['Di Young']);
  assert.deepEqual((await t.names(f({ field: 'birthday', op: 'is_empty' }))).sort(), ['Ann Insured', 'Bob Customer']);
  assert.deepEqual(await t.names(f({ field: 'birthday', op: 'more_than', value: 60, unit: 'years' })), ['Cy Senior']);
  assert.deepEqual(await t.names(f({ field: 'type', op: 'is', value: 'Insurance' })), ['Ann Insured']);
  assert.deepEqual(await t.names(f({ field: 'owner', op: 'is', value: m.id })), ['Bob Customer']);
  // the workflow step: Set Contact Type
  const w = await t.must('workflows', { action: 'create-workflow', name: 'Make vendor' });
  const saved = await t.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: 'vendor' } }, steps: [{ id: 's', type: 'set_contact_type', config: { type: 'Vendor' } }] }) });
  assert.equal(saved.statusCode, 200, saved.body);
  await t.must('workflows', { action: 'publish', workflow_id: w.id });
  await crm.setTags(t.scope, { contact_id: di.id, tags: ['vendor'] });
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  assert.deepEqual(await t.names('&contact_type=Vendor'), ['Di Young']);
  assert.ok(wf.builderCatalogue().actions.some((a) => a.key === 'set_contact_type' && a.status === 'live'));
  // an unknown type is skipped, not invented
  const w2 = await t.must('workflows', { action: 'create-workflow', name: 'Bad type' });
  await t.act('workflows', { action: 'save-json', workflow_id: w2.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: 'odd' } }, steps: [{ id: 's', type: 'set_contact_type', config: { type: 'Wizard' } }] }) });
  await t.must('workflows', { action: 'publish', workflow_id: w2.id });
  await crm.setTags(t.scope, { contact_id: bob.id, tags: ['odd'] });
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  assert.deepEqual(await t.names('&contact_type=Wizard'), []);
});

test('advanced filters: relative dates, do-not-disturb, numbers, linked records, AND inside a group and OR between groups', async () => {
  const t = await workspace();
  const a = await mk(t, 'Ada Deal'); const b = await mk(t, 'Ben NoDeal'); const c = await mk(t, 'Cat Dnd', { phone: '859-555-7000' });
  const stages = (await crm.readPipeline(t.scope)).stages;
  await crm.createOpportunityTx(t.scope, { contact_id: a.id, stage_id: stages[0].id, title: 'Open one', amount_cents: 100 });
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,?,?,?)", [c.id, 'sms', t.workspaceId, t.projectId, '8595557000', 'revoked', 1, 'test']);
  const co = await t.must('companies', { action: 'create-company', name: 'Linked Co' });
  await t.must('contacts', { action: 'set-company', contact_id: b.id, company_id: co.id });
  await q('UPDATE crm_contacts SET created_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id=?', [b.id]);
  const one1 = (f) => Object.entries(f).map(([k, v]) => `&adv_0_0_${k}=${encodeURIComponent(v)}`).join('');
  assert.deepEqual(await t.names(one1({ field: 'created', op: 'today' })), ['Cat Dnd', 'Ada Deal'], 'added today');
  assert.deepEqual(await t.names(one1({ field: 'created', op: 'more_than', value: 30, unit: 'days' })), ['Ben NoDeal']);
  assert.deepEqual(await t.names(one1({ field: 'created', op: 'in_last', value: 7, unit: 'days' })), ['Cat Dnd', 'Ada Deal']);
  assert.deepEqual(await t.names(one1({ field: 'open_deals', op: 'gte', value: 1 })), ['Ada Deal']);
  assert.deepEqual(await t.names(one1({ field: 'dnd', op: 'on', value: 'sms' })), ['Cat Dnd']);
  assert.deepEqual(await t.names(one1({ field: 'dnd', op: 'on', value: 'email' })), []);
  assert.deepEqual((await t.names(one1({ field: 'dnd', op: 'off', value: 'any' }))).sort(), ['Ada Deal', 'Ben NoDeal']);
  assert.deepEqual(await t.names(one1({ field: 'assoc', op: 'has', value: 'company' })), ['Ben NoDeal']);
  assert.deepEqual(await t.names(one1({ field: 'assoc', op: 'has', value: 'deal' })), ['Ada Deal']);
  assert.equal((await t.names(one1({ field: 'assoc', op: 'none', value: 'deal' }))).length, 2);
  // AND inside one group, OR between groups
  const and = `&adv_0_0_field=open_deals&adv_0_0_op=gte&adv_0_0_value=1&adv_0_1_field=name&adv_0_1_op=starts_with&adv_0_1_value=Ben`;
  assert.deepEqual(await t.names(and), [], 'both must hold');
  const or = `${and}&adv_1_0_field=dnd&adv_1_0_op=on&adv_1_0_value=sms`;
  assert.deepEqual(await t.names(or), ['Cat Dnd'], 'or the second group');
  // a custom object type
  const type = (await t.must('objects', { action: 'create-type', singular: 'Property', plural: 'Properties' }));
  const rec = await t.must('objects', { action: 'create-record', type_id: type.id, name: '12 Oak St', links: JSON.stringify([{ kind: 'contact', id: a.id }]) });
  assert.ok(rec.id);
  assert.deepEqual(await t.names(one1({ field: 'assoc', op: 'has', value: `object:${type.id}` })), ['Ada Deal']);
  // the same records as a column: the contact's linked records by name, only this workspace's types
  await t.must('contacts', { action: 'save-list-prefs', list_columns: ['email', `object:${type.id}`, 'object:99999'] });
  const withCol = await t.list();
  assert.deepEqual(withCol.showCols.map((c) => c.key), ['email', `object:${type.id}`], 'a type that does not exist here draws no column');
  assert.deepEqual(withCol.contacts.find((c) => c.id === a.id).assoc[`object:${type.id}`], ['12 Oak St']);
  assert.match(await t.page(), /12 Oak St/); assert.match(await t.page(), />Properties</);
  assert.equal((await t.act('contacts', { action: 'save-list-prefs', list_columns: ['object:abc'] })).statusCode, 400);
  // bad filters are a message, not a crash, and the list falls back to everyone
  const bad = await t.list(one1({ field: 'age', op: 'contains', value: 'x' })); assert.match(bad.filterError, /cannot be filtered/); assert.equal(bad.contacts.length, 3);
  // saved in a smart list
  const saved = await t.must('contacts', { action: 'save-list', name: 'Two groups', adv: JSON.stringify([[{ field: 'open_deals', op: 'gte', value: 1 }], [{ field: 'dnd', op: 'on', value: 'sms' }]]) });
  assert.deepEqual((await t.names(`&list=${saved.id}`)).sort(), ['Ada Deal', 'Cat Dnd']);
  const bulk = await t.must('contacts', { action: 'bulk', op: 'add-tag', list_id: saved.id, tag: 'from-list' });
  assert.equal(bulk.matched, 2); assert.deepEqual((await crm.readContact(t.scope, a.id)).tags, ['from-list']);
  // another workspace sees none of it
  const o = await workspace(); assert.deepEqual(await o.names(one1({ field: 'dnd', op: 'on', value: 'sms' })), []);
  assert.equal((await o.act('contacts', { action: 'bulk', op: 'add-tag', list_id: saved.id, tag: 'x' })).statusCode, 404);
});

test('an assigned-only login does not see deals it may not see in the open-deal count or the linked-deal filter', async () => {
  const t = await workspace(); const m = await member(t);
  const fstore = await import('../src/field/store.js');
  const a = await mk(t, 'Hidden Deal Person');
  const stages = (await crm.readPipeline(t.scope)).stages;
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: a.id, stage_id: stages[0].id, title: 'Hidden', amount_cents: 100 });
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Hidden Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [deal.id, job.id]);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned only', JSON.stringify(['jobs.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  const asOwner = (await t.list('&adv_0_0_field=open_deals&adv_0_0_op=gte&adv_0_0_value=1')).contacts;
  assert.equal(Number(asOwner.find((c) => c.id === a.id).open_deals), 1);
  const mine = (await (await m.get('contacts')).json()).extra;
  assert.equal(Number(mine.contacts.find((c) => c.id === a.id).open_deals), 0, 'the count leaves out a deal on a job it may not see');
  const linked = (await (await m.get('contacts', '&adv_0_0_field=assoc&adv_0_0_op=has&adv_0_0_value=deal')).json()).extra;
  assert.ok(!linked.contacts.some((c) => c.id === a.id), 'the contact whose only deal sits on a hidden job is not found through it');
  const peek = await m.b.get(`/crm/contact-peek/${a.id}?project=${t.projectId}`); assert.equal(peek.statusCode, 404, 'and cannot open the contact in the quick view');
});

// ---------- search (D-A1-037, D-A1-039) ----------
test('the search box reads the fields the project chose, and a regular expression only when the project allows it', async () => {
  const t = await workspace();
  await t.must('contacts', { action: 'create', name: 'Quinn Search', email: 'q@example.com', city: 'Winchester', description: 'needs a ladder', phone: '859-555-8000' });
  await t.must('contacts', { action: 'create', name: 'Rae Other', email: 'r@example.com', city: 'Berea' });
  assert.deepEqual(await t.names('&search=Winchester'), [], 'city is not searched by default');
  await t.must('contacts', { action: 'save-contact-config', search_fields: ['name', 'city', 'description'] });
  assert.deepEqual(await t.names('&search=Winchester'), ['Quinn Search']);
  assert.deepEqual(await t.names('&search=ladder'), ['Quinn Search']);
  assert.deepEqual(await t.names('&search=q@example.com'), [], 'email is no longer searched');
  assert.deepEqual(await t.names('&search=%25'), [], 'a percent sign is a character, not a wildcard');
  // regex
  assert.deepEqual(await t.names('&search=^Q.*h$&regex=1'), [], 'regex is off: the text is looked up as text');
  await t.must('contacts', { action: 'save-contact-config', search_regex: ['0', '1'] });
  assert.deepEqual(await t.names('&search=^Quinn&regex=1'), ['Quinn Search']);
  assert.deepEqual(await t.names('&search=Win.*ter&regex=1'), ['Quinn Search']);
  const bad = await t.list('&search=(unclosed&regex=1'); assert.match(bad.filterError, /pattern is not valid/);
  assert.match((await t.list(`&search=${'a'.repeat(120)}&regex=1`)).filterError, /80 characters/);
  assert.equal((await t.act('contacts', { action: 'save-contact-config', search_fields: ['password'] })).statusCode, 400);
  assert.equal((await t.act('contacts', { action: 'save-contact-config', search_fields: [] })).statusCode, 400);
  // a project of its own
  const o = await workspace(); await o.must('contacts', { action: 'create', name: 'Quinn Else', city: 'Winchester' });
  assert.deepEqual(await o.names('&search=Winchester'), [], "another workspace's setting is its own");
});

test('global search has modes (which kinds, how the words match) and contact filters, and the other workspace finds nothing', async () => {
  const a = await workspace(); const b = await workspace();
  const c1 = await mk(a, 'Maple Roofing', { phone: '859-555-9000' }); await mk(a, 'Old Maple', { phone: '859-555-9001' }); await mk(b, 'Maple Foreign');
  await crm.setTags(a.scope, { contact_id: c1.id, tags: ['vip'] });
  const stages = (await crm.readPipeline(a.scope)).stages;
  await crm.createOpportunityTx(a.scope, { contact_id: c1.id, stage_id: stages[0].id, title: 'Maple deck', amount_cents: 1 });
  const s = async (qs) => (await a.b.get(`/field/search?format=json&project=${a.projectId}&q=Maple${qs}`)).json().extra;
  const all = await s(''); assert.equal(all.contacts.length, 2); assert.equal(all.opportunities.length, 1);
  assert.equal((await s('&match=starts')).contacts.length, 1, 'starts with');
  assert.equal((await s('&match=exact')).contacts.length, 0, 'the whole value');
  const only = await s('&types=opportunities'); assert.equal(only.contacts.length, 0); assert.equal(only.opportunities.length, 1);
  assert.equal((await s('&tag=vip')).contacts.length, 1); assert.equal((await s('&tag=nope')).contacts.length, 0);
  assert.equal((await s('&status=lead')).contacts.length, 2); assert.equal((await s('&status=customer')).contacts.length, 0);
  const html = (await a.b.get(`/field/search?project=${a.projectId}&q=Maple`)).body; assert.match(html, /name="match"/); assert.match(html, /Press <kbd>\//);
  assert.equal((await s('&types=bogus')).contacts.length, 2, 'a kind that does not exist is ignored');
});

// ---------- tags (GHL-127) ----------
test('a tag can be made first, with a category and a description; it lists with 0 contacts, renames and deletes with its notes', async () => {
  const t = await workspace();
  const made = await t.must('custom-fields', { action: 'create-tag', tab: 'tags', tag: ' Roof-Leak ', category: 'Service', description: 'Calls about leaks', color: 'blue' });
  assert.equal(made.tag, 'roof-leak');
  const tags = (await t.get('custom-fields', '&tab=tags')).extra;
  const row1 = tags.tags.find((x) => x.tag === 'roof-leak');
  assert.equal(row1.contacts, 0); assert.equal(row1.category, 'Service'); assert.equal(row1.description, 'Calls about leaks'); assert.equal(row1.color, 'blue'); assert.deepEqual(tags.categories, ['Service']);
  assert.equal((await t.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'roof-leak' })).statusCode, 409);
  assert.equal((await t.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: '' })).statusCode, 400);
  assert.equal((await t.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'x'.repeat(51) })).statusCode, 400);
  assert.equal((await t.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'ok', color: 'plaid' })).statusCode, 400);
  assert.equal((await t.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'ok', category: 'c'.repeat(41) })).statusCode, 400);
  // it can be put on a contact, shows a count, and its notes stay
  const c = await mk(t, 'Tagged Person'); await crm.setTags(t.scope, { contact_id: c.id, tags: ['roof-leak', 'plain-used'] });
  const after = (await t.get('custom-fields', '&tab=tags')).extra.tags;
  assert.equal(after.find((x) => x.tag === 'roof-leak').contacts, 1); assert.equal(after.find((x) => x.tag === 'plain-used').defined, false);
  // notes on a tag that is only used
  await t.must('custom-fields', { action: 'update-tag', tab: 'tags', tag: 'plain-used', category: 'Service', description: 'Added by hand' });
  assert.deepEqual((await t.get('custom-fields', '&tab=tags&category=Service')).extra.tags.map((x) => x.tag), ['plain-used', 'roof-leak']);
  assert.deepEqual((await t.get('custom-fields', '&tab=tags&category=Nothing')).extra.tags, []);
  assert.equal((await t.act('custom-fields', { action: 'update-tag', tab: 'tags', tag: 'never-heard-of-it', category: 'x' })).statusCode, 404);
  // rename carries the notes, delete removes them
  await t.must('custom-fields', { action: 'rename-tag', tab: 'tags', tag: 'roof-leak', new_tag: 'leak-repair' });
  const renamed = (await t.get('custom-fields', '&tab=tags')).extra.tags.find((x) => x.tag === 'leak-repair');
  assert.equal(renamed.category, 'Service'); assert.equal(renamed.description, 'Calls about leaks'); assert.equal(renamed.contacts, 1);
  await t.must('custom-fields', { action: 'delete-tag', tab: 'tags', tag: 'leak-repair' });
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tags WHERE tag='leak-repair'"))[0].n, 0);
  assert.ok(!(await t.get('custom-fields', '&tab=tags')).extra.tags.some((x) => x.tag === 'leak-repair'));
  // the page has the form
  const html = (await t.b.get(`/crm/custom-fields?project=${t.projectId}&tab=tags`)).body; assert.match(html, /name="action" value="create-tag"/); assert.match(html, /Category/);
});

test('tags: only an owner or admin makes or describes them, and each workspace and project has its own', async () => {
  const a = await workspace(); const b = await workspace(); const m = await member(a);
  assert.equal((await m.act('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'sneaky' })).statusCode, 403);
  assert.equal((await m.act('custom-fields', { action: 'update-tag', tab: 'tags', tag: 'sneaky', category: 'x' })).statusCode, 403);
  await a.must('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'shared-name', category: 'A only' });
  assert.deepEqual((await b.get('custom-fields', '&tab=tags')).extra.tags, [], 'another workspace');
  await b.must('custom-fields', { action: 'create-tag', tab: 'tags', tag: 'shared-name', category: 'B only' });
  assert.equal((await a.get('custom-fields', '&tab=tags')).extra.tags[0].category, 'A only');
  const second = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second3-w11.example'])).insertId);
  const r = await a.b.get(`/crm/custom-fields?format=json&project=${second}&tab=tags`);
  assert.deepEqual(r.json().extra.tags, [], 'another project of the same workspace');
  await a.b.post(`/crm/custom-fields?format=json&project=${second}`, { action: 'create-tag', tab: 'tags', tag: 'shared-name', category: 'Second project' });
  assert.equal((await a.get('custom-fields', '&tab=tags')).extra.tags[0].category, 'A only');
  assert.equal((await m.get('custom-fields', '&tab=tags')).statusCode, 200, 'a member can read the list');
});

// ---------- contact page: settings, form fields, layout, auto-save (F-088, D-A1-001, D-A1-040) ----------
test('the Add-contact form and the contact page show the fields and sections the admin chose, in that order; a member cannot change them', async () => {
  const t = await workspace(); const m = await member(t);
  const c = await mk(t, 'Layout Person', { phone: '859-555-1234' });
  const addForm = (html) => html.slice(html.indexOf('<h3>Add a contact</h3>'), html.indexOf('Save contact'));
  const before = addForm(await t.page('&add=1'));
  assert.ok(before.indexOf('name="email"') < before.indexOf('name="company"'));
  await t.must('contacts', { action: 'save-contact-config', add_show_name: '1', add_pos_name: '1', add_show_phone: '1', add_pos_phone: '2', add_show_company: '1', add_pos_company: '3', add_show_email: '0', add_pos_email: '4', add_show_birthday: '1', add_pos_birthday: '5' });
  const html = addForm(await t.page('&add=1'));
  assert.ok(!html.includes('name="email"'), 'a hidden field is not asked');
  assert.ok(html.indexOf('name="phone"') < html.indexOf('name="company"') && html.indexOf('name="company"') < html.indexOf('name="birthday"'), 'in the chosen order');
  assert.ok(!html.includes('name="description"'), 'an unlisted field is gone');
  // the page layout
  await t.must('contacts', { action: 'save-contact-config', sec_show_details: '1', sec_pos_details: '1', sec_show_notes: '1', sec_pos_notes: '2', sec_show_tags: '1', sec_pos_tags: '3', sec_show_jobs: '0', sec_pos_jobs: '4', sec_show_feed: '0' });
  const rec = await t.page(`&contact=${c.id}`);
  const sections = [...rec.matchAll(/data-section="(\w+)"/g)].map((x) => x[1]);
  assert.deepEqual(sections, ['details', 'notes', 'tags']);
  await t.must('contacts', { action: 'save-contact-config', detail_show_phone: '1', detail_pos_phone: '1', detail_show_name: '1', detail_pos_name: '2', detail_show_email: '0' });
  const form = (await t.page(`&contact=${c.id}`)); const start = form.indexOf('data-contact-form'); const details = form.slice(start, form.indexOf('Save</button>', start));
  assert.ok(!details.includes('name="email"')); assert.ok(details.indexOf('name="phone"') < details.indexOf('name="name"'));
  assert.equal((await m.act('contacts', { action: 'save-contact-config', autosave: '1' })).statusCode, 403);
  assert.equal((await m.act('contacts', { action: 'reset-contact-config' })).statusCode, 403);
  assert.equal((await t.act('contacts', { action: 'save-contact-config', add_fields: ['bogus'] })).statusCode, 400);
  // the member sees the admin's layout
  const mine = await (await m.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}`)).body;
  assert.deepEqual([...mine.matchAll(/data-section="(\w+)"/g)].map((x) => x[1]), ['details', 'notes', 'tags']);
  // another workspace keeps its own layout
  const o = await workspace(); const oc = await mk(o, 'Other Layout');
  assert.ok([...(await o.page(`&contact=${oc.id}`)).matchAll(/data-section="(\w+)"/g)].length > 5);
  // reset
  await t.must('contacts', { action: 'reset-contact-config' });
  assert.ok([...(await t.page(`&contact=${c.id}`)).matchAll(/data-section="(\w+)"/g)].length > 5);
});

test('auto-save is a project setting: the details form carries data-autosave only when it is on, and the save is the same update call', async () => {
  const t = await workspace(); const c = await mk(t, 'Auto Person');
  assert.ok(!/data-contact-form\s+data-autosave/.test(await t.page(`&contact=${c.id}`)), 'off by default');
  await t.must('contacts', { action: 'save-contact-config', autosave: ['0', '1'] });
  const html = await t.page(`&contact=${c.id}`);
  assert.match(html, /data-contact-form data-autosave/); assert.match(html, /data-autosave-status/); assert.match(html, /crm-contacts\.js/);
  const saved = await t.must('contacts', { action: 'update', contact_id: c.id, revision: c.revision, company: 'Typed Without Clicking Save' });
  assert.equal(saved.revision, c.revision + 1, 'the reply carries the new revision the page puts back in its form');
  assert.equal((await t.act('contacts', { action: 'update', contact_id: c.id, revision: c.revision, company: 'stale' })).statusCode, 409, 'a stale page is refused, not overwritten');
});

test('tags on the contact page apply or cancel together: the checkboxes and the new-tags box save in one Apply', async () => {
  const t = await workspace(); const c = await mk(t, 'Tag Person');
  await crm.setTags(t.scope, { contact_id: c.id, tags: ['keep-me', 'drop-me'] });
  await crm.setTags(t.scope, { contact_id: (await mk(t, 'Other Person')).id, tags: ['elsewhere'] });
  const html = await t.page(`&contact=${c.id}`);
  assert.match(html, /data-tag-editor/); assert.match(html, /data-tag-bar/); assert.match(html, /data-tag-cancel/);
  assert.match(html, /name="tags" value="keep-me" checked/); assert.match(html, /name="tags" value="elsewhere" >/);
  const r = await t.must('contacts', { action: 'save-tags', contact_id: c.id, tags: ['keep-me', 'elsewhere', 'new one, another'] });
  assert.deepEqual(r.tags.sort(), ['another', 'elsewhere', 'keep-me', 'new one']);
  assert.deepEqual((await crm.readContact(t.scope, c.id)).tags.sort(), ['another', 'elsewhere', 'keep-me', 'new one']);
  const none = await t.must('contacts', { action: 'save-tags', contact_id: c.id, tags: ['', ''] }); assert.deepEqual(none.tags, [], 'unticking everything removes them all');
});

// ---------- invoices and subscriptions from the contact (D-A1-043) ----------
test('the contact page starts an invoice, an estimate or a subscription with the customer already chosen; a role without money sees no buttons', async () => {
  const t = await workspace(); const m = await member(t);
  const c = await mk(t, 'Billing Person');
  await mk(t, 'Zed Second');
  const html = await t.page(`&contact=${c.id}`);
  assert.match(html, new RegExp(`/crm/payments\\?project=${t.projectId}&amp;tab=invoices&amp;add=1&amp;contact_id=${c.id}|/crm/payments\\?project=${t.projectId}&tab=invoices&add=1&contact_id=${c.id}`));
  assert.match(html, /tab=subscriptions&(amp;)?contact_id=/);
  const inv = (await t.b.get(`/crm/payments?project=${t.projectId}&tab=invoices&add=1&contact_id=${c.id}`)).body;
  assert.match(inv, new RegExp(`<option value="${c.id}" selected>Billing Person`), 'the invoice form has the customer picked');
  const sub = (await t.b.get(`/crm/payments?project=${t.projectId}&tab=subscriptions&contact_id=${c.id}`)).body;
  assert.match(sub, new RegExp(`<option value="${c.id}" selected>Billing Person`), 'the subscription form has the customer picked');
  // a role that cannot see money gets no buttons
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'No money', JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  const limited = await m.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}`);
  assert.ok(!/tab=invoices&(amp;)?add=1/.test(limited.body)); assert.match(limited.body, /cannot see money/);
});

// ---------- quick view (D-A1-041) ----------
test('the quick view gives one contact, scoped to its workspace and project, and hides money from a role without money.view', async () => {
  const a = await workspace(); const b = await workspace();
  const c = await mk(a, 'Quick Person', { phone: '859-555-5000' });
  await crm.setTags(a.scope, { contact_id: c.id, tags: ['vip'] });
  const stages = (await crm.readPipeline(a.scope)).stages;
  await crm.createOpportunityTx(a.scope, { contact_id: c.id, stage_id: stages[0].id, title: 'Quick deal', amount_cents: 123400 });
  await crm.addNote(a.scope, { contact_id: c.id, body: 'peek note' });
  const r = await a.b.get(`/crm/contact-peek/${c.id}?project=${a.projectId}`); assert.equal(r.statusCode, 200);
  const p = r.json().contact;
  assert.equal(p.name, 'Quick Person'); assert.deepEqual(p.tags, ['vip']); assert.equal(p.deals[0].title, 'Quick deal'); assert.equal(p.deals[0].amount_cents, 123400); assert.equal(p.notes[0].body, 'peek note');
  assert.equal((await b.b.get(`/crm/contact-peek/${c.id}?project=${b.projectId}`)).statusCode, 404, 'another workspace');
  assert.equal((await b.b.get(`/crm/contact-peek/${c.id}?project=${a.projectId}`)).statusCode, 404, "another workspace's session on this project");
  const second = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second4-w11.example'])).insertId);
  assert.equal((await a.b.get(`/crm/contact-peek/${c.id}?project=${second}`)).statusCode, 404, 'another project');
  assert.equal((await createBrowser(app).get(`/crm/contact-peek/${c.id}?project=${a.projectId}`)).statusCode === 200, false, 'signed out');
  assert.equal((await a.b.get(`/crm/contact-peek/999999?project=${a.projectId}`)).statusCode, 404);
  const m = await member(a);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [a.workspaceId, 'No money', JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [a.workspaceId, m.id, role]);
  const limited = (await m.b.get(`/crm/contact-peek/${c.id}?project=${a.projectId}`)).json().contact;
  assert.equal(limited.deals[0].amount_cents, null, 'no amount without money.view');
  const noView = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [a.workspaceId, 'Nothing', JSON.stringify([])])).insertId;
  const m2 = await member(a); await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [a.workspaceId, m2.id, noView]);
  assert.equal((await m2.b.get(`/crm/contact-peek/${c.id}?project=${a.projectId}`)).statusCode, 403, 'a role that cannot see customers');
  // the pipeline and calendar pages open it
  assert.match((await a.b.get(`/crm/opportunities?project=${a.projectId}&tab=list`)).body + (await a.b.get(`/crm/opportunities?project=${a.projectId}`)).body, /data-peek-contact="\d+"/);
});

// ---------- workflow: find by an other email ----------
test('the Find Contact step finds a contact by one of its other emails', async () => {
  const t = await workspace();
  const target = await mk(t, 'Finder Target');
  await t.must('contacts', { action: 'update', contact_id: target.id, revision: target.revision, extra_email: ['hidden.alias@example.com'] });
  const trig = await mk(t, 'Finder Trigger');
  const w = await t.must('workflows', { action: 'create-workflow', name: 'Find by alias' });
  const saved = await t.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: 'find' } }, steps: [
    { id: 'f', type: 'find_contact', config: { by: 'email', value: 'Hidden.Alias@example.com', switch: 'yes', if_missing: 'end' } }, { id: 'n', type: 'add_note', config: { body: 'found by alias' } }] }) });
  assert.equal(saved.statusCode, 200, saved.body);
  await t.must('workflows', { action: 'publish', workflow_id: w.id });
  await crm.setTags(t.scope, { contact_id: trig.id, tags: ['find'] });
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=? AND body='found by alias'", [target.id]))[0].n, 1);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=? AND body='found by alias'", [trig.id]))[0].n, 0);
  // another workspace's alias is invisible
  const o = await workspace(); const oc = await mk(o, 'Foreign'); await o.must('contacts', { action: 'update', contact_id: oc.id, revision: oc.revision, extra_email: ['foreign.alias@example.com'] });
  const w2 = await t.must('workflows', { action: 'create-workflow', name: 'Find foreign' });
  await t.act('workflows', { action: 'save-json', workflow_id: w2.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: 'foreign' } }, steps: [{ id: 'f', type: 'find_contact', config: { by: 'email', value: 'foreign.alias@example.com', switch: 'yes', if_missing: 'end' } }, { id: 'n', type: 'add_note', config: { body: 'should not land' } }] }) });
  await t.must('workflows', { action: 'publish', workflow_id: w2.id });
  await crm.setTags(t.scope, { contact_id: trig.id, tags: ['find', 'foreign'] });
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_notes WHERE body='should not land'"))[0].n, 0);
});

// ---------- a user-defined column label is text, never markup ----------
test('a custom object type named with HTML shows as a column header and as a title, escaped', async () => {
  const t = await workspace();
  const evil = '<img src=x onerror=alert(1)>';
  const type = await t.must('objects', { action: 'create-type', singular: 'Thing', plural: evil });
  await t.must('contacts', { action: 'save-list-prefs', list_columns: ['email', `object:${type.id}`] });
  await mk(t, 'Esc Person');
  const html = await t.page();
  assert.ok(!html.includes(evil), 'the raw tag is not in the page');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!/<img src=x/.test(html));
});
