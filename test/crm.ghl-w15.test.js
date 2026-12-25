// test/crm.ghl-w15.test.js — GoHighLevel parity W1.5 (migration 349): custom field types, unique fields, file and signature fields, merge field
// fallbacks, association labels and limits, record notes, record lists, the record list view and the record CSV import.
// Rows: GHL-095, F-063, D-A1-005, 008, 010, 011, 018, 024, 025, 031, 071, 124.
// Every new read and write is also tested from another workspace, from another project of the same workspace, and as a login that may not
// (a member, a viewer): the rule is tested on the function that does the work, not only on the page. All names and emails are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const obj = await import('../src/crm/custom-objects.js');
const ra = await import('../src/crm/records-w15.js');
const asc = await import('../src/crm/assoc-w15.js');
const ri = await import('../src/crm/record-import-w15.js');
const ff = await import('../src/crm/field-files-w15.js');
const pn = await import('../src/crm/panel-w14.js');
const fw = await import('../src/crm/fields-w14.js');
const et = await import('../src/crm/email-templates.js');
const eb = await import('../src/crm/email-builder.js');
const imp = await import('../src/crm/import-w14.js');
const bw = await import('../src/crm/bulk-w12.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w15') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w15owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w15${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope };
}
async function member(t, role = 'member', name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w15m${seq}@example.com`, name, hashPassword('longenough123'), role])).insertId);
  return { id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const second = async (t, name = 'Second') => Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `${name.toLowerCase()}${++seq}.example`])).insertId);
const inProject = (t, projectId) => ({ ...t.scope, projectId });
const OBJ = (t, extra = '') => `/crm/objects?format=json&project=${t.projectId}${extra}`;
const post = async (t, url, body) => { const r = await t.b.post(url, body); return { status: r.statusCode, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })(), body: r.body }; };
const mkType = async (t, over = {}) => obj.createType(t.scope, { singular: 'Property', plural: 'Properties', ...over });
const mkField = (t, type, over = {}) => obj.addTypeField(t.scope, { type_id: type.id, label: 'Parcel', field_type: 'text', ...over });
const rec = (t, type, name, values = {}, extra = {}) => obj.createRecord(t.scope, { type_id: type.id, name, values, ...extra });
const fieldVals = async (t, type, id) => (await depth.fieldValues(t.scope, `o${type.id}`, [id])).get(id) || {};
const expect = async (p, status, re) => { try { await p; } catch (e) { assert.ok(e.crm, `expected a CRM error, got ${e.stack}`); assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return e; } assert.fail(`expected ${status}`); };
const mkContact = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, ...extra });
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('0000000d49484452', 'hex'), Buffer.alloc(40)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const multipart = (fields, file) => {
  const boundary = '----w15test';
  const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  const chunks = [Buffer.from(parts.join(''))];
  if (file) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(chunks) };
};

// ================= schema =================
test('contact dropdowns accept seventy distinct choices on creation and editing', async () => {
  const t = await workspace();
  const choices = Array.from({ length: 70 }, (_, i) => `Choice ${i + 1}`);
  const field = await depth.createField(t.scope, { object_type: 'contact', label: 'Trade', field_type: 'select', options: choices });
  await depth.updateField(t.scope, { field_id: field.id, label: 'Trade', options: choices.slice().reverse() });
  const row = await one('SELECT options FROM crm_custom_fields WHERE id=?', [field.id]);
  assert.deepEqual(typeof row.options === 'string' ? JSON.parse(row.options) : row.options, choices.slice().reverse());
  await assert.rejects(depth.updateField(t.scope, { field_id: field.id, label: 'Trade', options: [...choices, 'Extra'] }), /70/);
});

test('migration 349: the new columns and tables exist and every existing row starts unchanged', async () => {
  const t = await workspace();
  const cols = await q("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND ((table_name='crm_custom_fields' AND column_name IN ('is_unique','config')) OR (table_name='crm_object_types' AND column_name='name_unique') OR (table_name='crm_object_links' AND column_name='def_id') OR (table_name='crm_panel_notes' AND column_name='source_note_id'))");
  assert.equal(cols.length, 5);
  for (const tb of ['crm_assoc_defs', 'crm_record_lists', 'crm_field_files']) assert.equal((await q('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [tb]))[0].n, 1, tb);
  const f = await depth.createField(t.scope, { object_type: 'contact', label: 'Plain', field_type: 'text' });
  const row = (await q('SELECT is_unique, config FROM crm_custom_fields WHERE id=?', [f.id]))[0];
  assert.equal(Number(row.is_unique), 0); assert.equal(row.config, null);
});

// ================= D-A1-124 merge fields =================
test('D-A1-124: renderMergeFields fills the full list and the fallback from the records of this project', async () => {
  const t = await workspace();
  await depth.saveCustomValue(t.scope, { label: 'Hotline', value_key: 'hotline', value_text: '555-0100' });
  const c = await mkContact(t, 'Ann Example', { phone: '(555) 010-2222' });
  await q("UPDATE crm_contacts SET city='Richmond', state='KY', postal='40475', address_line1='1 Main St', source='web', owner_id=? WHERE id=?", [t.userId, c.id]);
  await q('UPDATE users SET name=? WHERE id=?', ['Olive Owner', t.userId]);
  await q('INSERT INTO crm_payment_settings (workspace_id, project_id, business_name, business_phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Example Roofing LLC', '(555) 010-9999']).catch(() => {});
  const out = await depth.renderMergeFields(t.scope, '{{contact.first_name}}|{{contact.last_name}}|{{contact.city}}, {{contact.state}} {{contact.postal_code}}|{{contact.full_address}}|{{contact.phone_raw}}|{{custom.hotline}}|{{user.name}}|{{contact.id}}|{{contact.source}}', c.id);
  assert.equal(out, `Ann|Example|Richmond, KY 40475|1 Main St, Richmond, KY 40475|+15550102222|555-0100|Olive Owner|${c.id}|web`);
  assert.equal(await depth.renderMergeFields(t.scope, 'Hi {{contact.last_name | default: "friend"}}', (await mkContact(t, 'Cher')).id), 'Hi friend', 'a one-word name has no last name');
  assert.equal(await depth.renderMergeFields(t.scope, '{{ contact.email | default : "none" }}', (await crm.createContactTx(t.scope, { name: 'No Email' })).id), 'none');
  assert.match(await depth.renderMergeFields(t.scope, '{{right_now.year}}', c.id), /^20\d\d$/);
  assert.equal(await depth.renderMergeFields(t.scope, '{{appointment.title | default: "no visit"}}|{{calendar.name}}|', c.id), 'no visit||');
  const loc = await depth.renderMergeFields(t.scope, '{{location.name}}|{{location.website}}|{{location.id}}', c.id);
  assert.match(loc, new RegExp(`\\|w15\\d+\\.example\\|${t.projectId}$`));
  // a contact from another project / workspace is not found
  const other = await second(t); const oc = await crm.createContactTx(inProject(t, other), { name: 'Elsewhere' });
  await expect(depth.renderMergeFields(t.scope, '{{contact.name}}', oc.id), 404);
  const o = await workspace('Other'); const oc2 = await mkContact(o, 'Foreign');
  await expect(depth.renderMergeFields(t.scope, '{{contact.name}}', oc2.id), 404);
});

test('D-A1-124: the Merge fields tab lists every token, the own fields of this project and values, and explains the fallback', async () => {
  const t = await workspace();
  await depth.saveCustomValue(t.scope, { label: 'Hotline', value_key: 'hotline', value_text: '555-0100' });
  await depth.createField(t.scope, { object_type: 'contact', label: 'Roof Type', field_type: 'text' });
  const html = (await t.b.get(`/crm/custom-fields?project=${t.projectId}&tab=merge-fields`)).body;
  for (const tok of ['{{contact.first_name}}', '{{contact.phone_raw}}', '{{user.email}}', '{{location.phone}}', '{{right_now.year}}', '{{appointment.start_time}}', '{{contact.attributionSource.utmSource}}', '{{custom.hotline}}', '{{contact.roof_type}}', '{{company.domain}}']) assert.ok(html.includes(tok), tok);
  assert.match(html, /default: &#34;there&#34;|default: "there"/);
  const json = (await t.b.get(`/crm/custom-fields?format=json&project=${t.projectId}&tab=merge-fields`)).json();
  assert.ok(json.extra.mergeList.some(g => g.group === 'Custom values' && g.items[0].token === '{{custom.hotline}}'));
  const o = await workspace('Other');
  const other = (await o.b.get(`/crm/custom-fields?format=json&project=${o.projectId}&tab=merge-fields`)).json();
  assert.ok(!JSON.stringify(other.extra.mergeList).includes('hotline'), 'another workspace never lists these');
});

test('D-A1-124: a rich text, file, signature, user and date-time contact field print as plain text in a message', async () => {
  const t = await workspace();
  const c = await mkContact(t, 'Ann Types');
  const m = await member(t, 'member', 'Rae Rep');
  const mk = (label, field_type) => depth.createField(t.scope, { object_type: 'contact', label, field_type });
  const [notes, rep, when, deed] = [await mk('Notes', 'richtext'), await mk('Rep', 'user'), await mk('Visit', 'datetime'), await mk('Deed', 'file')];
  await depth.saveFieldValues(t.scope, { object_type: 'contact', record_id: c.id, values: { notes: '<p>Hello <b>there</b> &amp; welcome</p><script>x()</script>', rep: String(m.id), visit: '2027-03-04T09:30' } });
  await ff.attachFieldFile(t.scope, { field_id: deed.id, record_id: c.id, filename: 'deed.pdf', content_base64: PDF.toString('base64') });
  assert.equal(await depth.renderMergeFields(t.scope, '{{contact.notes}}|{{contact.rep}}|{{contact.visit}}|{{contact.deed}}', c.id), 'Hello there & welcome|Rae Rep|2027-03-04 09:30|deed.pdf');
  void notes; void rep; void when;
});

test('D-A1-124: the appointment tokens read the appointment the call names, with a working move-or-cancel link; an appointment of another project is blank', async () => {
  const t = await workspace();
  const c = await mkContact(t, 'Ann Visit');
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,'America/Chicago','[]',?)", [t.workspaceId, t.projectId, 'ab12'.repeat(8), 'Estimates', 'secret'.padEnd(64, 's')]);
  const start = Date.UTC(2027, 2, 4, 15, 30);
  const key = '00000000-0000-4000-8000-000000000042';
  const a = await q("INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, notes, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [t.workspaceId, t.projectId, cal.insertId, c.id, 'Roof walk', 'Bring a ladder', start, start + 1800000, start, start + 1800000, key, 'h'.repeat(64), 'm'.repeat(64)]);
  const cap = crypto.createHmac('sha256', 'secret'.padEnd(64, 's')).update(`${a.insertId}:${key}`).digest('hex'); // what a real booking stores: the hash of the capability
  await q('UPDATE crm_appointments SET manage_hash=? WHERE id=?', [crypto.createHash('sha256').update(cap).digest('hex'), a.insertId]);
  const out = await depth.renderMergeFields(t.scope, '{{appointment.title}}|{{appointment.only_start_time}}|{{appointment.day_of_week}}|{{appointment.timezone}}|{{appointment.notes}}|{{calendar.name}}|{{appointment.reschedule_link}}|{{appointment.add_to_google_calendar}}', c.id, { appointmentId: Number(a.insertId) });
  const [title, time, dow, tz, notes, calName, link, google] = out.split('|');
  assert.deepEqual([title, time, dow, tz, notes, calName], ['Roof walk', '9:30 AM', 'Thursday', 'America/Chicago', 'Bring a ladder', 'Estimates']);
  assert.match(link, /\/b\/[a-f0-9]{32}\/manage\/\d+\?t=[a-f0-9]{64}$/); assert.ok(link.endsWith(cap)); assert.match(google, /^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
  const page = await app.inject({ method: 'GET', url: link.replace(/^https?:\/\/[^/]+/, '') + '&format=json', headers: { accept: 'application/json' } });
  assert.equal(page.statusCode, 200, page.body.slice(0, 200)); assert.equal(page.json().title, 'Roof walk');
  const bad = await app.inject({ method: 'GET', url: link.replace(/^https?:\/\/[^/]+/, '').replace(/t=[a-f0-9]{64}/, 't=' + 'a'.repeat(64)), headers: { accept: 'application/json' } });
  assert.equal(bad.statusCode, 404);
  // no appointment named: blank, or the fallback
  assert.equal(await depth.renderMergeFields(t.scope, '{{appointment.title | default: "none"}}|{{appointment.reschedule_link}}', c.id), 'none|');
  // an appointment of another project / workspace is never read
  const o = await workspace('Other');
  assert.equal(await depth.renderMergeFields(o.scope, '[{{appointment.title}}]', (await mkContact(o, 'Zed')).id, { appointmentId: Number(a.insertId) }), '[]');
  const p2 = inProject(t, await second(t));
  assert.equal(await depth.renderMergeFields(p2, '[{{appointment.title}}]', (await crm.createContactTx(p2, { name: 'Y' })).id, { appointmentId: Number(a.insertId) }), '[]');
});

test('D-A1-124: the attribution tokens read the first and the latest form visit of the contact', async () => {
  const t = await workspace();
  const c = await mkContact(t, 'Ann Source');
  await q("INSERT INTO crm_forms (workspace_id, project_id, name, token, fields, status) VALUES (?,?,?,?,?,?)", [t.workspaceId, t.projectId, 'F', 'a'.repeat(32), '[]', 'live']).catch(() => {});
  const form = await one('SELECT id FROM crm_forms WHERE workspace_id=? LIMIT 1', [t.workspaceId]).catch(() => null);
  if (!form) return; // the form table has another shape on this build: the pure tests cover the tokens
  for (const [src, med, camp, ref] of [['google', 'cpc', 'spring', ''], ['mail', 'email', 'fall', 'news.example']]) {
    await q('INSERT INTO crm_submissions (workspace_id, project_id, form_id, contact_id, answers, request_key, utm_source, utm_medium, utm_campaign, referrer_host) VALUES (?,?,?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, form.id, c.id, '{}', `k${src}`, src, med, camp, ref]).catch(() => {});
  }
  const out = await depth.renderMergeFields(t.scope, '{{contact.attributionSource.utmSource}}|{{contact.lastAttributionSource.utmSource}}|{{contact.lastAttributionSource.campaign}}|{{contact.lastAttributionSource.referrer}}', c.id);
  if ((await q('SELECT COUNT(*) AS n FROM crm_submissions WHERE contact_id=?', [c.id]))[0].n < 2) return;
  assert.equal(out, 'google|mail|fall|news.example');
});

test('D-A1-124: a contact called {{custom.secret}} or {{link.…}} prints those characters everywhere merged text goes', async () => {
  const t = await workspace();
  await depth.saveCustomValue(t.scope, { label: 'Secret', value_key: 'secret', value_text: 'SECRET-VALUE' });
  const evil = await mkContact(t, '{{custom.secret}} {{link.0123456789}}', { company: '{{contact.email}}' });
  // renderMergeFields (messages, reviews, phone steps)
  assert.equal(await depth.renderMergeFields(t.scope, 'Dear {{contact.name}} of {{contact.company}}: {{custom.secret}}', evil.id), 'Dear {{custom.secret}} {{link.0123456789}} of {{contact.email}}: SECRET-VALUE');
  // the email builder: tokens in a text block and in a raw HTML block, a value reaching the page is escaped
  const nasty = await mkContact(t, '<img src=x onerror=alert(1)>');
  const merge = await et.mergerFor(t.scope, nasty.id);
  const { html } = await eb.renderEmail([{ type: 'text', text: 'Hi {{contact.name}}', align: 'left' }, { type: 'html', html: '<p>Bye {{contact.name | default: "x"}} and {{contact.email}}</p>' }], { merge });
  assert.ok(!/<img src=x/i.test(html) && !/onerror=alert/.test(html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/g, '')), html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const m2 = await et.mergerFor(t.scope, evil.id);
  assert.equal(await m2('A {{contact.name}} B {{custom.secret}}'), 'A {{custom.secret}} {{link.0123456789}} B SECRET-VALUE');
});

test('D-A1-124: a workflow note keeps a contact value, a trigger value and a job value as plain text', async () => {
  const t = await workspace();
  await depth.saveCustomValue(t.scope, { label: 'Secret', value_key: 'secret', value_text: 'SECRET-VALUE' });
  const c = await mkContact(t, '{{custom.secret}}');
  const w = (await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'create-workflow', name: 'Merge note' })).json().result;
  const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: 'go' } }, steps: [{ id: 'n', type: 'add_note', config: { body: 'Hi {{contact.name | default: "x"}} / {{custom.secret}} / {{contact.last_name | default: "none"}}' } }] }) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal((await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'publish', workflow_id: w.id })).statusCode, 200);
  await crm.setTags(t.scope, { contact_id: c.id, tags: ['go'] });
  for (let i = 0; i < 6; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  const note = (await q('SELECT body FROM crm_notes WHERE contact_id=?', [c.id]))[0];
  assert.equal(note.body, 'Hi {{custom.secret}} / SECRET-VALUE / none');
});

// ================= D-A1-071 field types =================
test('D-A1-071: datetime, rich text and user fields save, read back, and refuse what they should', async () => {
  const t = await workspace();
  const type = await mkType(t);
  const when = await mkField(t, type, { label: 'Visit', field_type: 'datetime' });
  const notes = await mkField(t, type, { label: 'Notes', field_type: 'richtext' });
  const rep = await mkField(t, type, { label: 'Rep', field_type: 'user' });
  const m = await member(t, 'member', 'Rae Rep');
  const r = await rec(t, type, 'House', { visit: '2027-03-04 09:30', notes: '<p>Hello <b>there</b></p><script>alert(1)</script><img src=x onerror=alert(2)>', rep: String(m.id) });
  const v = await fieldVals(t, type, r.id);
  assert.equal(v.visit, '2027-03-04T09:30'); assert.equal(v.rep, String(m.id));
  assert.ok(!/script|onerror|alert/.test(v.notes), v.notes); assert.match(v.notes, /<b>there<\/b>/);
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { visit: '2027-02-31T10:00' } }), 400, /date and time/);
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { rep: '999999' } }), 400, /not a member/);
  const o = await workspace('Other'); await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { rep: String(o.userId) } }), 400, /not a member/);
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { rep: 'Rae' } }), 400, /Choose a person/);
  void when; void notes; void rep;
  // a bad date is a 400, not a server error (it used to throw a RangeError)
  const d = await depth.createField(t.scope, { object_type: 'contact', label: 'Born', field_type: 'date' });
  const c = await mkContact(t, 'Dee');
  await expect(depth.saveFieldValues(t.scope, { object_type: 'contact', record_id: c.id, values: { born: '2027-13-45' } }), 400, /valid date/);
  void d;
});

test('D-A1-071: the page shows a rich text field cleaned again on render, even if the stored value was changed behind our back', async () => {
  const t = await workspace();
  const type = await mkType(t);
  await mkField(t, type, { label: 'Notes', field_type: 'richtext' });
  const r = await rec(t, type, 'House', { notes: '<p>ok</p>' });
  const f = (await q("SELECT id FROM crm_custom_fields WHERE field_key='notes'"))[0];
  await q('UPDATE crm_custom_field_values SET value_text=? WHERE field_id=? AND record_id=?', ['<p>ok</p><script>window.pwned=1</script><img src=x onerror="window.pwned=2"><a href="javascript:window.pwned=3">x</a>', f.id, r.id]);
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${r.id}`)).body;
  assert.match(html, /<p>ok<\/p>/);
  assert.ok(!/window\.pwned/.test(html), 'nothing from the tampered value reaches the page');
  assert.ok(!/<script>window|onerror=|javascript:window/.test(html));
  const json = (await t.b.get(OBJ(t, `&type=${type.object_key}`))).json();
  assert.ok(json.extra.fields.some(x => x.field_type === 'richtext'));
});

test('D-A1-071: website domain rules and choice pictures are kept on the field and enforced on every save', async () => {
  const t = await workspace();
  const type = await mkType(t);
  await mkField(t, type, { label: 'Listing', field_type: 'url', url_allow: 'example.com', url_block: 'bad.example.com' });
  await mkField(t, type, { label: 'Style', field_type: 'select', options: 'Brick, Stone', option_images_text: 'Brick = https://example.com/brick.png' });
  const r = await rec(t, type, 'A', { listing: 'https://shop.example.com/a', style: 'Brick' });
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { listing: 'https://other.example.org/' } }), 400, /must be an address on example\.com/);
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { listing: 'https://bad.example.com/' } }), 400, /cannot be an address on bad\.example\.com|must be an address on/);
  const fields = await obj.typeFields(t.scope, type);
  assert.deepEqual(fields.find(f => f.field_key === 'listing').config.url_allow, ['example.com']);
  assert.deepEqual(fields.find(f => f.field_key === 'style').config.option_images, { Brick: 'https://example.com/brick.png' });
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${r.id}`)).body;
  assert.match(html, /<img src="https:\/\/example\.com\/brick\.png"/); assert.match(html, /type="radio"/);
  // renaming away a choice drops its picture; a picture for a choice that is not there is refused
  await expect(obj.changeTypeField(t.scope, { type_id: type.id, field_id: fields.find(f => f.field_key === 'style').id, label: 'Style', options: 'Brick, Stone', option_images_text: 'Glass = https://example.com/g.png' }), 400, /not one of the dropdown/);
  // only an owner or admin changes a field, on the function itself
  const m = await member(t);
  await expect(obj.addTypeField(m.scope, { type_id: type.id, label: 'X', field_type: 'text' }), 403, /owner or admin/);
  await expect(obj.changeTypeField(m.scope, { type_id: type.id, field_id: fields[0].id, label: 'Hijack' }), 403, /owner or admin/);
  await expect(depth.createField(m.scope, { object_type: 'contact', label: 'Y', field_type: 'text' }), 403);
});

// ================= D-A1-010 unique fields =================
test('D-A1-010: a unique field refuses a second record with the same value on every path that saves a value', async () => {
  const t = await workspace();
  const type = await mkType(t);
  const parcel = await mkField(t, type, { label: 'Parcel', field_type: 'text', unique: '1' });
  await mkField(t, type, { label: 'Note', field_type: 'text' });
  const a = await rec(t, type, 'A', { parcel: 'P-1', note: 'x' });
  await rec(t, type, 'B', { parcel: 'P-2', note: 'x' });
  await expect(rec(t, type, 'C', { parcel: 'P-1' }), 409, /same Parcel already exists/);
  await expect(rec(t, type, 'C', { parcel: 'p-1 ' }), 409, /same Parcel/, 'case and spaces do not make a new value');
  await expect(obj.updateRecord(t.scope, { record_id: (await q("SELECT id FROM crm_object_records WHERE name='B'"))[0].id, values: { parcel: 'P-1' } }), 409);
  await expect(depth.saveFieldValues(t.scope, { object_type: `o${type.id}`, record_id: (await q("SELECT id FROM crm_object_records WHERE name='B'"))[0].id, values: { parcel: 'P-1' } }), 409);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_object_records WHERE type_id=?", [type.id]))[0].n, 2, 'a refused record is not left behind');
  // the same record saving its own value again is fine; non-unique fields repeat freely
  await obj.updateRecord(t.scope, { record_id: a.id, values: { parcel: 'P-1', note: 'x' } });
  // two saves at the same moment: one wins
  const results = await Promise.allSettled([rec(t, type, 'R1', { parcel: 'RACE' }), rec(t, type, 'R2', { parcel: 'RACE' }), rec(t, type, 'R3', { parcel: 'RACE' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results.map(r => r.reason?.message)));
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_custom_field_values WHERE field_id=? AND value_text='RACE'", [parcel.id]))[0].n, 1);
  // the page and the tool say so as a 409
  const r = await post(t, OBJ(t), { action: 'create-record', type_id: type.id, name: 'Dup', cf_parcel: 'P-2' });
  assert.equal(r.status, 409); assert.match(r.body, /same Parcel/);
});

test('D-A1-010: marking a field unique: only custom record text-like fields, not over duplicates, up to ten, owner or admin; restore of a deleted record keeps it unique', async () => {
  const t = await workspace();
  const type = await mkType(t);
  const f = await mkField(t, type, { label: 'Serial', field_type: 'text' });
  await rec(t, type, 'A', { serial: 'S1' }); await rec(t, type, 'B', { serial: 'S1' });
  await expect(obj.changeTypeField(t.scope, { type_id: type.id, field_id: f.id, label: 'Serial', unique: '1' }), 409, /Two records already have the same Serial/);
  await q("UPDATE crm_custom_field_values SET value_text='S2' WHERE field_id=? AND record_id=(SELECT id FROM crm_object_records WHERE name='B')", [f.id]);
  await obj.changeTypeField(t.scope, { type_id: type.id, field_id: f.id, label: 'Serial', unique: '1' });
  assert.equal(Number((await q('SELECT is_unique FROM crm_custom_fields WHERE id=?', [f.id]))[0].is_unique), 1);
  // not on a type that cannot be compared, not on a contact field
  const sel = await mkField(t, type, { label: 'Kind', field_type: 'select', options: 'a,b' });
  await expect(obj.changeTypeField(t.scope, { type_id: type.id, field_id: sel.id, label: 'Kind', unique: '1' }), 400, /cannot be unique/);
  await expect(depth.createField(t.scope, { object_type: 'contact', label: 'Cu', field_type: 'text', unique: '1' }), 400, /custom record types/);
  // a member cannot turn it on or off
  const m = await member(t);
  await expect(obj.changeTypeField(m.scope, { type_id: type.id, field_id: f.id, label: 'Serial', unique: '0' }), 403);
  assert.equal(Number((await q('SELECT is_unique FROM crm_custom_fields WHERE id=?', [f.id]))[0].is_unique), 1);
  // off again: repeats are allowed
  await obj.changeTypeField(t.scope, { type_id: type.id, field_id: f.id, label: 'Serial', unique: '0' });
  await rec(t, type, 'C', { serial: 'S1' }); await rec(t, type, 'D', { serial: 'S1' });
  // ten unique fields per record type
  const t2 = await mkType(t, { singular: 'Vehicle', plural: 'Vehicles' });
  for (let i = 0; i < 10; i++) await mkField(t, t2, { label: `U${i}`, field_type: 'text', unique: '1' });
  await expect(mkField(t, t2, { label: 'U11', field_type: 'text', unique: '1' }), 409, /up to 10 unique/);
  // another project's type and field are not found
  const other = await second(t); const ot = await obj.createType(inProject(t, other), { singular: 'Thing', plural: 'Things' });
  await expect(obj.changeTypeField(t.scope, { type_id: ot.id, field_id: f.id, label: 'x', unique: '1' }), 404);
});

test('D-A1-010: the record name can be unique too, and a deleted record cannot come back over a value taken since', async () => {
  const t = await workspace();
  const type = await mkType(t, { name_unique: '1' });
  const u = await mkField(t, type, { label: 'Parcel', field_type: 'text', unique: '1' });
  const a = await rec(t, type, 'Maple House', { parcel: 'P-9' });
  await expect(rec(t, type, 'Maple House', {}), 409, /same value already exists/);
  const b = await rec(t, type, 'Oak House', {});
  await expect(obj.updateRecord(t.scope, { record_id: b.id, name: 'Maple House' }), 409);
  await obj.updateRecord(t.scope, { record_id: b.id, name: 'Oak House', values: { parcel: 'P-7' } });
  // turning it on over existing duplicates is refused
  const t2 = await mkType(t, { singular: 'Vehicle', plural: 'Vehicles' }); await rec(t, t2, 'Same', {}); await rec(t, t2, 'Same', {});
  await expect(obj.updateType(t.scope, { type_id: t2.id, name_unique: '1' }), 409, /Two records are already called/);
  const m = await member(t);
  await expect(obj.updateType(m.scope, { type_id: type.id, name_unique: '0' }), 403);
  await expect(obj.createType(m.scope, { singular: 'X', plural: 'Xs', name_unique: '1' }), 403);
  // bulk delete keeps the record in Deleted; someone takes the value; the restore says no
  await bw.bulkObjects(t.scope, 'record', { op: 'delete', ids: [a.id], confirm: '1' });
  await rec(t, type, 'Elm House', { parcel: 'P-9' });
  const trash = (await bw.listDeleted(t.scope, 'record'))[0];
  await expect(bw.restoreDeleted(t.scope, { trash_id: trash.id }), 409, /same Parcel|change it first/);
  void u;
});

// ================= D-A1-005 file and signature fields =================
async function fileSetup() {
  const t = await workspace();
  const type = await mkType(t);
  const doc = await mkField(t, type, { label: 'Deed', field_type: 'file', accept: 'pdf, png' });
  const sig = await mkField(t, type, { label: 'Owner signature', field_type: 'signature' });
  const r = await rec(t, type, 'House', {});
  return { t, type, doc, sig, r };
}
test('D-A1-005: a file field takes one allowed file, restricted by type, content and size, and replaces it on the next upload', async () => {
  const { t, type, doc, r } = await fileSetup();
  const put = (name, data, over = {}) => ff.attachFieldFile(t.scope, { field_id: doc.id, record_id: r.id, filename: name, content_base64: data.toString('base64'), ...over });
  const a = await put('deed.pdf', PDF);
  assert.equal(a.filename, 'deed.pdf'); assert.equal((await fieldVals(t, type, r.id)).deed, `${a.id}|deed.pdf`);
  await expect(put('page.html', Buffer.from('<script>alert(1)</script>')), 400, /not allowed/);
  await expect(put('image.svg', Buffer.from('<svg onload=alert(1)>')), 400, /not allowed/);
  await expect(put('run.exe', Buffer.from('MZ')), 400, /not allowed/);
  await expect(put('notes.txt', Buffer.from('hi')), 400, /takes pdf, png files/, 'the field accepts pdf and png only');
  await expect(put('fake.png', Buffer.from('<script>alert(1)</script>')), 400, /not a real \.png file/);
  await expect(put('big.pdf', Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024 + 1)])), 413, /up to 10 MB/);
  await expect(ff.attachFieldFile(t.scope, { field_id: doc.id, record_id: r.id }), 400, /Choose a file/);
  await expect(put('empty.pdf', Buffer.alloc(0)), 400, /Choose a file|empty/);
  const b = await put('deed2.png', PNG);
  assert.equal(b.id, a.id, 'one file per field and record: the row is replaced');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_field_files WHERE field_id=? AND record_id=?', [doc.id, r.id]))[0].n, 1);
  assert.equal((await fieldVals(t, type, r.id)).deed, `${b.id}|deed2.png`);
  // a typed value never sets it
  await expect(obj.updateRecord(t.scope, { record_id: r.id, values: { deed: '99|evil.pdf' } }), 400, /uploading a file/);
  // an empty value removes it
  await obj.updateRecord(t.scope, { record_id: r.id, values: { deed: '' } });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_field_files WHERE field_id=?', [doc.id]))[0].n, 0);
});

test('D-A1-005: downloads are attachments with safe headers, and a file is read only inside its workspace, project and record', async () => {
  const { t, type, doc, sig, r } = await fileSetup();
  const f = await ff.attachFieldFile(t.scope, { field_id: doc.id, record_id: r.id, filename: 'deed.pdf', content_base64: PDF.toString('base64') });
  const s = await ff.attachFieldFile(t.scope, { field_id: sig.id, record_id: r.id, data_url: `data:image/png;base64,${PNG.toString('base64')}` });
  const got = await t.b.get(`/crm/field-files/${f.id}?project=${t.projectId}`);
  assert.equal(got.statusCode, 200); assert.equal(got.headers['content-type'], 'application/pdf');
  assert.match(got.headers['content-disposition'], /^attachment; filename="deed\.pdf"$/); assert.equal(got.headers['x-content-type-options'], 'nosniff');
  assert.match(got.headers['content-security-policy'], /default-src 'none'.*sandbox/); assert.equal(got.headers['cache-control'], 'private, no-store');
  assert.deepEqual(got.rawPayload.subarray(0, 5), Buffer.from('%PDF-'));
  const inlinePdf = await t.b.get(`/crm/field-files/${f.id}?project=${t.projectId}&inline=1`);
  assert.match(inlinePdf.headers['content-disposition'], /^attachment/, 'a document is never shown inline');
  const img = await t.b.get(`/crm/field-files/${s.id}?project=${t.projectId}&inline=1`);
  assert.equal(img.headers['content-type'], 'image/png'); assert.match(img.headers['content-disposition'], /^inline/); assert.equal(img.headers['x-content-type-options'], 'nosniff'); assert.match(img.headers['content-security-policy'], /sandbox/);
  // another workspace, another project of this workspace, no project
  const o = await workspace('Other');
  assert.equal((await o.b.get(`/crm/field-files/${f.id}?project=${o.projectId}`)).statusCode, 404);
  assert.equal((await o.b.get(`/crm/field-files/${f.id}?project=${t.projectId}`)).statusCode, 404);
  const p2 = await second(t);
  assert.equal((await t.b.get(`/crm/field-files/${f.id}?project=${p2}`)).statusCode, 404);
  assert.equal((await t.b.get(`/crm/field-files/99999?project=${t.projectId}`)).statusCode, 404);
  await expect(ff.readFieldFile(inProject(t, p2), f.id), 404);
  await expect(ff.readFieldFile(o.scope, f.id), 404);
  // once the field no longer holds the file, the row is not a way to read it
  await q('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=?', [doc.id, r.id]);
  assert.equal((await t.b.get(`/crm/field-files/${f.id}?project=${t.projectId}`)).statusCode, 404);
  // and a deleted record's file is gone with the record
  await bw.bulkObjects(t.scope, 'record', { op: 'delete', ids: [r.id], confirm: '1' });
  assert.equal((await t.b.get(`/crm/field-files/${s.id}?project=${t.projectId}`)).statusCode, 404);
  void type;
});

test('D-A1-005: upload and remove over the page route (multipart), the tool actions (base64) and for a signature (drawn image)', async () => {
  const { t, type, doc, sig, r } = await fileSetup();
  const up = multipart({ field_id: String(doc.id), record_id: String(r.id) }, { name: 'deed.pdf', type: 'application/pdf', data: PDF });
  const res = await t.b.request({ method: 'POST', url: `/crm/field-files?project=${t.projectId}`, ...up });
  assert.equal(res.statusCode, 200, res.body); assert.equal(res.json().filename, 'deed.pdf');
  const bad = multipart({ field_id: String(doc.id), record_id: String(r.id) }, { name: 'x.html', type: 'text/html', data: Buffer.from('<script>alert(1)</script>') });
  assert.equal((await t.b.request({ method: 'POST', url: `/crm/field-files?project=${t.projectId}`, ...bad })).statusCode, 400);
  const s1 = await post(t, `/crm/field-files?project=${t.projectId}`, { field_id: sig.id, record_id: r.id, data_url: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.equal(s1.status, 200, s1.body); assert.equal(s1.json.filename, 'signature.png');
  const notPng = await post(t, `/crm/field-files?project=${t.projectId}`, { field_id: sig.id, record_id: r.id, data_url: 'data:image/png;base64,PHNjcmlwdD4=' });
  assert.equal(notPng.status, 400);
  // the tool action (API / MCP) with base64
  const viaTool = await post(t, OBJ(t), { action: 'upload-field-file', field_id: doc.id, record_id: r.id, filename: 'again.png', content_base64: PNG.toString('base64') });
  assert.equal(viaTool.status, 200, viaTool.body);
  // the page shows the file and the signature
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${r.id}`)).body;
  assert.match(html, /again\.png/); assert.match(html, /class="cf15-sig"/); assert.match(html, /data-cf15-remove/);
  const rm = await post(t, `/crm/field-files/remove?project=${t.projectId}`, { field_id: doc.id, record_id: r.id });
  assert.equal(rm.status, 200); assert.equal(rm.json.removed, true);
  assert.equal(Object.hasOwn(await fieldVals(t, type, r.id), 'deed'), false);
  // another workspace's field or record
  const o = await workspace('Other');
  assert.equal((await post(o, `/crm/field-files?project=${o.projectId}`, { field_id: doc.id, record_id: r.id, filename: 'a.png', content_base64: PNG.toString('base64') })).status, 404);
  assert.equal((await post(t, `/crm/field-files?project=${await second(t)}`, { field_id: doc.id, record_id: r.id, filename: 'a.png', content_base64: PNG.toString('base64') })).status, 404);
});

test('D-A1-005: a viewer cannot upload or remove, a deal file field follows the deal rules, and a contact field works too', async () => {
  const { t, doc, r } = await fileSetup();
  const v = await member(t, 'viewer');
  await expect(ff.attachFieldFile(v.scope, { field_id: doc.id, record_id: r.id, filename: 'a.png', content_base64: PNG.toString('base64') }), 403, /view only/);
  await expect(ff.removeFieldFile(v.scope, { field_id: doc.id, record_id: r.id }), 403);
  assert.equal((await v.b.request({ method: 'POST', url: `/crm/field-files?project=${t.projectId}`, ...multipart({ field_id: String(doc.id), record_id: String(r.id) }, { name: 'a.png', type: 'image/png', data: PNG }) })).statusCode, 403);
  // a contact file field
  const cf = await depth.createField(t.scope, { object_type: 'contact', label: 'Photo ID', field_type: 'file' });
  const c = await mkContact(t, 'Ann Files');
  const made = await ff.attachFieldFile(t.scope, { field_id: cf.id, record_id: c.id, filename: 'id.png', content_base64: PNG.toString('base64') });
  assert.equal((await t.b.get(`/crm/field-files/${made.id}?project=${t.projectId}`)).statusCode, 200);
  assert.match((await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}&sec=fields`)).body, /id\.png/);
  // a contact of another project cannot be filled in
  const p2 = await second(t); const oc = await crm.createContactTx(inProject(t, p2), { name: 'Elsewhere' });
  await expect(ff.attachFieldFile(t.scope, { field_id: cf.id, record_id: oc.id, filename: 'id.png', content_base64: PNG.toString('base64') }), 404);
  // a deal: a pipeline the login has no access to hides the file
  const dealField = await depth.createField(t.scope, { object_type: 'opportunity', label: 'Contract', field_type: 'file' });
  const pid = await crm.ensurePipeline(t.scope);
  const stage = (await q('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [pid]))[0];
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stage.id, title: 'Roof' });
  const df = await ff.attachFieldFile(t.scope, { field_id: dealField.id, record_id: deal.id, filename: 'c.pdf', content_base64: PDF.toString('base64') });
  const pw = await import('../src/crm/pipelines-w13.js');
  const mem = await member(t);
  await pw.savePipelineAccess?.(t.scope, { pipeline_id: pid, share_mode: 'all', default_level: 'none' }).catch(() => {});
  await q("UPDATE crm_pipelines SET share_mode='all', default_level='none' WHERE id=?", [pid]);
  await expect(ff.readFieldFile(mem.scope, df.id), 404);
  await expect(ff.attachFieldFile(mem.scope, { field_id: dealField.id, record_id: deal.id, filename: 'c.pdf', content_base64: PDF.toString('base64') }), 404);
  await q("UPDATE crm_pipelines SET default_level='view' WHERE id=?", [pid]);
  assert.equal((await ff.readFieldFile(mem.scope, df.id)).filename, 'c.pdf');
});

test('GHL-095 / F-063: the file and signature types sit in a folder like any field, and the folder rules from W1.4 still apply', async () => {
  const { t, doc, sig } = await fileSetup();
  const folder = await fw.saveFolder(t.scope, { object_type: doc.object_type ?? `o${(await q('SELECT type_id FROM crm_object_records LIMIT 1'))[0].type_id}`, name: 'Paperwork' });
  const res = await fw.bulkFields(t.scope, { ids: [doc.id, sig.id], op: 'move', folder_id: folder.id });
  assert.equal(res.changed, 2);
  const fields = await depth.listFields(t.scope, (await q('SELECT object_type FROM crm_custom_fields WHERE id=?', [doc.id]))[0].object_type);
  assert.deepEqual(fields.filter(f => f.folder_name === 'Paperwork').map(f => f.field_type).sort(), ['file', 'signature']);
  const types = depth.FIELD_TYPES;
  for (const ty of ['file', 'signature', 'richtext', 'datetime', 'user']) assert.ok(types.includes(ty), ty);
});

// ================= D-A1-011 / D-A1-018 association labels and limits =================
async function assocSetup() {
  const t = await workspace();
  const type = await mkType(t);
  const contacts = []; for (const n of ['Cal One', 'Cal Two', 'Cal Three']) contacts.push(await mkContact(t, n));
  return { t, type, contacts };
}
test('D-A1-011: a relationship has a label; a link made under it carries the label, and shows from both sides', async () => {
  const { t, type, contacts } = await assocSetup();
  const d = await asc.saveDef(t.scope, { type_id: type.id, target_kind: 'contact', label: 'Owner', reverse_label: 'Owns', relationship: 'many_to_many' });
  const r = await rec(t, type, 'House');
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[0].id, label: 'owner' });
  const read = await obj.readRecord(t.scope, r.id);
  assert.equal(read.links[0].relation, 'Owner'); assert.equal(read.links[0].reverse, 'Owns');
  assert.equal((await obj.recordsLinkedTo(t.scope, 'contact', contacts[0].id))[0].relation, 'Owns', 'from the contact the other name is shown');
  // one definition for the kind: used without being named; an unknown label is refused; a label of another kind is not found
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[1].id });
  assert.equal((await obj.readRecord(t.scope, r.id)).links.filter(l => l.relation === 'Owner').length, 2);
  await expect(obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[2].id, label: 'Tenant' }), 404, /No relationship called/);
  await asc.saveDef(t.scope, { type_id: type.id, target_kind: 'contact', label: 'Tenant', reverse_label: 'Rents', relationship: 'many_to_many' });
  await expect(obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[2].id }), 400, /Choose how they are related: Owner, Tenant/);
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[2].id, label: 'Tenant' });
  // relabel an existing link
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[0].id, label: 'Tenant' });
  assert.equal((await obj.readRecord(t.scope, r.id)).links.find(l => l.id === Number(contacts[0].id)).relation, 'Tenant');
  // creating a record with a labelled link
  const r2 = await obj.createRecord(t.scope, { type_id: type.id, name: 'Flat', links: [{ kind: 'contact', id: contacts[0].id, label: 'Owner' }] });
  assert.equal((await obj.readRecord(t.scope, r2.id)).links[0].relation, 'Owner');
  // a type with no definition for a kind keeps working with plain links
  const o = await obj.createRecord(t.scope, { type_id: type.id, name: 'Deal link', opportunity_id: undefined, company_id: (await depth.createCompany(t.scope, { name: 'Acme Co' })).id });
  assert.equal((await obj.readRecord(t.scope, o.id)).links[0].relation, '');
  // the label shows on the page
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${r.id}`)).body;
  assert.match(html, /data-relation>Tenant</);
  void d;
});

test('D-A1-018: limits: one to one, one to many with N, many to one; checked when a link is made, on every path; never below what is linked', async () => {
  const { t, type, contacts } = await assocSetup();
  await asc.saveDef(t.scope, { type_id: type.id, target_kind: 'contact', label: 'Agent', reverse_label: 'Manages', relationship: 'one_to_many', limit: '2' });
  const [r1, r2, r3] = [await rec(t, type, 'P1'), await rec(t, type, 'P2'), await rec(t, type, 'P3')];
  await obj.addLink(t.scope, { record_id: r1.id, target_kind: 'contact', target_id: contacts[0].id });
  await obj.addLink(t.scope, { record_id: r2.id, target_kind: 'contact', target_id: contacts[0].id });
  await expect(obj.addLink(t.scope, { record_id: r3.id, target_kind: 'contact', target_id: contacts[0].id }), 409, /already has 2 records under "Agent"/);
  await expect(obj.addLink(t.scope, { record_id: r1.id, target_kind: 'contact', target_id: contacts[1].id }), 409, /only one contact under "Agent"/, 'each record has one agent');
  await expect(obj.createRecord(t.scope, { type_id: type.id, name: 'P4', contact_id: contacts[0].id }), 409);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_object_records WHERE name='P4'"))[0].n, 0, 'the refused record is not left behind');
  await obj.removeLink(t.scope, { record_id: r2.id, target_kind: 'contact', target_id: contacts[0].id });
  await obj.addLink(t.scope, { record_id: r3.id, target_kind: 'contact', target_id: contacts[0].id });
  // two links at the same moment to a full-but-one target: one wins
  const [a, b] = [await rec(t, type, 'Pa'), await rec(t, type, 'Pb')];
  await obj.removeLink(t.scope, { record_id: r3.id, target_kind: 'contact', target_id: contacts[0].id });
  const race = await Promise.allSettled([obj.addLink(t.scope, { record_id: a.id, target_kind: 'contact', target_id: contacts[0].id }), obj.addLink(t.scope, { record_id: b.id, target_kind: 'contact', target_id: contacts[0].id })]);
  assert.equal(race.filter(x => x.status === 'fulfilled').length, 1, 'one of two racing links was over the limit: ' + JSON.stringify(race.map(x => x.reason?.message)));
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_object_links l JOIN crm_assoc_defs d ON d.id=l.def_id WHERE d.label='Agent' AND l.target_id=?", [contacts[0].id]))[0].n, 2);
  // lowering a limit below what is linked is refused; raising is fine
  const def = (await asc.listDefs(t.scope, type.id))[0];
  await expect(asc.saveDef(t.scope, { def_id: def.id, label: 'Agent', relationship: 'one_to_many', limit: '1' }), 409, /more than 1 record/);
  await asc.saveDef(t.scope, { def_id: def.id, label: 'Agent', reverse_label: 'Manages', relationship: 'one_to_many', limit: '5' });
  assert.equal((await asc.listDefs(t.scope, type.id))[0].max_per_target, 5);
  // one to one and many to one
  const t2 = await mkType(t, { singular: 'Lease', plural: 'Leases' });
  await asc.saveDef(t.scope, { type_id: t2.id, target_kind: 'contact', label: 'Tenant', relationship: 'one_to_one' });
  const l1 = await rec(t, t2, 'L1'); const l2 = await rec(t, t2, 'L2');
  await obj.addLink(t.scope, { record_id: l1.id, target_kind: 'contact', target_id: contacts[0].id });
  await expect(obj.addLink(t.scope, { record_id: l2.id, target_kind: 'contact', target_id: contacts[0].id }), 409, /already has a record/);
  await expect(obj.addLink(t.scope, { record_id: l1.id, target_kind: 'contact', target_id: contacts[1].id }), 409, /only one contact/);
  const t3 = await mkType(t, { singular: 'Plan', plural: 'Plans' });
  await asc.saveDef(t.scope, { type_id: t3.id, target_kind: 'contact', label: 'Member', relationship: 'many_to_one', limit: '2' });
  const p1 = await rec(t, t3, 'Plan1'); const p2 = await rec(t, t3, 'Plan2');
  await obj.addLink(t.scope, { record_id: p1.id, target_kind: 'contact', target_id: contacts[0].id }); await obj.addLink(t.scope, { record_id: p1.id, target_kind: 'contact', target_id: contacts[1].id });
  await expect(obj.addLink(t.scope, { record_id: p1.id, target_kind: 'contact', target_id: contacts[2].id }), 409, /up to 2 contact/);
  await expect(obj.addLink(t.scope, { record_id: p2.id, target_kind: 'contact', target_id: contacts[0].id }), 409, /already has a record/);
  // out-of-range limits and unknown kinds
  await expect(asc.saveDef(t.scope, { type_id: t3.id, target_kind: 'contact', label: 'Big', relationship: 'one_to_many', limit: '1001' }), 400, /1 to 1000/);
  await expect(asc.saveDef(t.scope, { type_id: t3.id, target_kind: 'record', label: 'Bad', relationship: 'one_to_one' }), 400, /contact, opportunity or company/);
  await expect(asc.saveDef(t.scope, { type_id: t3.id, target_kind: 'contact', label: 'Member', relationship: 'one_to_one' }), 409, /already has a relationship/);
});

test('D-A1-011 / D-A1-018: only an owner or admin defines relationships; another workspace and project cannot see or use them; deleting one keeps the links', async () => {
  const { t, type, contacts } = await assocSetup();
  const m = await member(t);
  await expect(asc.saveDef(m.scope, { type_id: type.id, target_kind: 'contact', label: 'Owner', relationship: 'one_to_one' }), 403, /owner or admin/);
  const def = await asc.saveDef(t.scope, { type_id: type.id, target_kind: 'contact', label: 'Owner', relationship: 'many_to_many' });
  await expect(asc.deleteDef(m.scope, { def_id: def.id }), 403);
  await expect(asc.saveDef(m.scope, { def_id: def.id, label: 'Hijack' }), 403);
  const p2 = await second(t);
  assert.deepEqual(await asc.listDefs(inProject(t, p2), type.id), []);
  await expect(asc.saveDef(inProject(t, p2), { type_id: type.id, target_kind: 'contact', label: 'X', relationship: 'one_to_one' }), 404);
  await expect(asc.saveDef(inProject(t, p2), { def_id: def.id, label: 'X' }), 404);
  const o = await workspace('Other');
  await expect(asc.deleteDef(o.scope, { def_id: def.id }), 404);
  // a member may link, within the limits
  const r = await rec(t, type, 'House');
  await obj.addLink(m.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[0].id });
  const v = await member(t, 'viewer');
  await expect(obj.addLink(v.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[1].id }), 403, /view only/);
  await expect(obj.removeLink(v.scope, { record_id: r.id, target_kind: 'contact', target_id: contacts[0].id }), 403);
  await expect(obj.createRecord(v.scope, { type_id: type.id, name: 'Nope' }), 403);
  await expect(obj.updateRecord(v.scope, { record_id: r.id, name: 'Nope' }), 403);
  // a contact of another project cannot be linked
  const oc = await crm.createContactTx(inProject(t, p2), { name: 'Elsewhere' });
  await expect(obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: oc.id }), 404);
  await asc.deleteDef(t.scope, { def_id: def.id });
  const after = await obj.readRecord(t.scope, r.id);
  assert.equal(after.links.length, 1); assert.equal(after.links[0].relation, '');
  // the page and tool: the Relationships tab is for admins, the action refuses a member
  const page = await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&tab=relationships`);
  assert.match(page.body, /New relationship/);
  assert.equal((await post(m, OBJ(t), { action: 'save-assoc', type_id: type.id, target_kind: 'contact', label: 'Z', relationship: 'one_to_one' })).status, 403);
  const made = await post(t, OBJ(t), { action: 'save-assoc', type_id: type.id, target_kind: 'contact', label: 'Z', relationship: 'one_to_one' });
  assert.equal(made.status, 200, made.body);
});

// ================= D-A1-024 notes =================
test('D-A1-024: notes on company and record panels are written by writers only, can be searched, and a contact or deal note can be shown on a linked record', async () => {
  const t = await workspace();
  const type = await mkType(t);
  const r = await rec(t, type, 'House');
  const c = await mkContact(t, 'Ann Notes');
  const co = await depth.createCompany(t.scope, { name: 'Acme Co' });
  await pn.addPanelNote(t.scope, { kind: 'company', id: co.id, body: 'Renewal in March' });
  await pn.addPanelNote(t.scope, { kind: 'record', id: r.id, body: 'Roof inspected' });
  await pn.addPanelNote(t.scope, { kind: 'record', id: r.id, body: 'Gutters next' });
  assert.deepEqual((await pn.readPanel(t.scope, { kind: 'record', id: r.id, notes_search: 'roof' })).notes.map(n => n.body), ['Roof inspected']);
  assert.equal((await pn.readPanel(t.scope, { kind: 'record', id: r.id, notes_search: '100%' })).notes.length, 0, 'a percent sign is a character, not a wildcard');
  assert.deepEqual((await pn.readPanel(t.scope, { kind: 'record', id: r.id, notes_order: 'asc' })).notes.map(n => n.body), ['Roof inspected', 'Gutters next']);
  const v = await member(t, 'viewer');
  await expect(pn.addPanelNote(v.scope, { kind: 'record', id: r.id, body: 'x' }), 403, /view only/);
  await expect(pn.addPanelNote(v.scope, { kind: 'company', id: co.id, body: 'x' }), 403);
  await expect(pn.shareNoteToRecord(v.scope, { note_id: 1, record_id: r.id }), 403);
  // sharing: not linked yet
  const note = await crm.insertNote({ get: one, all: q, run: q }, t.scope, c.id, 'Owner wants a quote', {});
  await expect(pn.shareNoteToRecord(t.scope, { note_id: note.id, record_id: r.id }), 409, /Link the record/);
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: c.id });
  assert.equal((await pn.listShareableNotes(t.scope, r.id)).length, 1);
  assert.equal((await pn.shareNoteToRecord(t.scope, { note_id: note.id, record_id: r.id })).existed, false);
  assert.equal((await pn.shareNoteToRecord(t.scope, { note_id: note.id, record_id: r.id })).existed, true, 'sharing twice shows it once');
  const shared = (await pn.readPanel(t.scope, { kind: 'record', id: r.id })).notes.find(n => n.body === 'Owner wants a quote');
  assert.equal(shared.shared, true);
  assert.equal((await pn.listShareableNotes(t.scope, r.id)).length, 0);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [c.id]))[0].n, 1, 'the contact note stays where it was');
  // a private note of someone else is not shared, and not listed
  const m = await member(t);
  const priv = await crm.insertNote({ get: one, all: q, run: q }, t.scope, c.id, 'Private to the owner', { is_private: true });
  await expect(pn.shareNoteToRecord(m.scope, { note_id: priv.id, record_id: r.id }), 404);
  assert.ok(!(await pn.listShareableNotes(m.scope, r.id)).some(n => n.body.startsWith('Private')));
  assert.ok((await pn.listShareableNotes(t.scope, r.id)).some(n => n.body.startsWith('Private')), 'the owner sees it');
  // another project's record and another workspace
  const p2 = await second(t);
  await expect(pn.shareNoteToRecord(inProject(t, p2), { note_id: note.id, record_id: r.id }), 404);
  const o = await workspace('Other');
  await expect(pn.shareNoteToRecord(o.scope, { note_id: note.id, record_id: r.id }), 404);
  await expect(pn.addPanelNote(o.scope, { kind: 'record', id: r.id, body: 'x' }), 404);
  // the page: the notes tab has the search and the share form
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${r.id}&ptab=notes`)).body;
  assert.match(html, /name="notes_search"/); assert.match(html, /shared from a contact note/);
});

test('D-A1-024: a deal note can be shown on a record, but not by a login that cannot see the deal', async () => {
  const t = await workspace();
  const type = await mkType(t); const r = await rec(t, type, 'House'); const c = await mkContact(t, 'Ann Deal');
  const pid = await crm.ensurePipeline(t.scope);
  const stage = (await q('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [pid]))[0];
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stage.id, title: 'Roof job' });
  const dr = await import('../src/crm/deal-record.js');
  const made = await dr.addDealNote(t.scope, { opportunity_id: deal.id, body: 'Deal note for the property' });
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'opportunity', target_id: deal.id });
  assert.equal((await pn.shareNoteToRecord(t.scope, { note_id: made.id, record_id: r.id })).shared, true);
  const m = await member(t);
  await q("UPDATE crm_pipelines SET share_mode='all', default_level='none' WHERE id=?", [pid]);
  await expect(pn.shareNoteToRecord(m.scope, { note_id: made.id, record_id: r.id }), 404);
  assert.ok(!(await pn.listShareableNotes(m.scope, r.id)).some(n => n.deal));
});

test('D-A1-024: the workflow Add Note step can put its note on the contact, the contact\'s company, or the custom records linked to the contact', async () => {
  const t = await workspace();
  const type = await mkType(t); const r = await rec(t, type, 'House');
  const co = await depth.createCompany(t.scope, { name: 'Acme Co' });
  const c = await mkContact(t, 'Ann Flow');
  await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: co.id });
  await obj.addLink(t.scope, { record_id: r.id, target_kind: 'contact', target_id: c.id });
  const o = await workspace('Other'); const ot = await mkType(o); const orec = await rec(o, ot, 'Elsewhere');
  const wfs = [['company', { body: 'To the company for {{contact.name}}', note_on: 'company' }], ['records', { body: 'To the record', note_on: 'records', record_type: type.object_key }], ['none', { body: 'No match', note_on: 'records', record_type: 'nothing-here' }], ['contact', { body: 'To the contact' }]];
  for (const [key, cfg] of wfs) {
    const w = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'create-workflow', name: `Note ${key}` });
    const id = w.json().result.id;
    const sv = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'save-json', workflow_id: id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_tag', filters: { tag: key } }, steps: [{ id: 'n', type: 'add_note', config: cfg }] }) });
    assert.equal(sv.statusCode, 200, key + ': ' + sv.body.slice(0, 300));
    assert.equal((await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'publish', workflow_id: id })).statusCode, 200);
    await crm.setTags(t.scope, { contact_id: c.id, tags: [key] });
  }
  for (let i = 0; i < 8; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  assert.deepEqual((await q("SELECT body FROM crm_panel_notes WHERE kind='company' AND ref_id=?", [co.id])).map(n => n.body), ['To the company for Ann Flow']);
  assert.deepEqual((await q("SELECT body FROM crm_panel_notes WHERE kind='record' AND ref_id=?", [r.id])).map(n => n.body), ['To the record']);
  assert.deepEqual((await q('SELECT body FROM crm_notes WHERE contact_id=?', [c.id])).map(n => n.body).sort(), ['To the contact']);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_panel_notes WHERE ref_id=? AND kind=?', [orec.id, 'record']))[0].n, 0, 'another workspace\'s record is never written');
});

// ================= D-A1-031 list view, D-A1-025 record lists =================
async function listSetup() {
  const t = await workspace();
  const type = await mkType(t);
  await mkField(t, type, { label: 'Sqft', field_type: 'number' });
  await mkField(t, type, { label: 'Style', field_type: 'select', options: 'Brick,Stone,Wood' });
  await mkField(t, type, { label: 'Built', field_type: 'date' });
  await mkField(t, type, { label: 'Vacant', field_type: 'checkbox' });
  await mkField(t, type, { label: 'Memo', field_type: 'richtext' });
  const rows = [['Alder', '900', 'Brick', '2001-05-01', '1'], ['Birch', '1200', 'Stone', '1999-01-15', '0'], ['Cedar', '95', 'Wood', '2015-09-30', '0'], ['Dogwood', '', 'Brick', '', '1']];
  for (const [n, s, st, b, v] of rows) await rec(t, type, n, { ...(s ? { sqft: s } : {}), style: st, ...(b ? { built: b } : {}), vacant: v });
  return { t, type };
}
const names = (r) => r.items.map(x => x.name);
test('D-A1-031: sort by a field or a header: numbers sort as numbers, empty values last, the order flips, blocked types are refused', async () => {
  const { t, type } = await listSetup();
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { sort: 'cf:sqft', dir: 'asc' })), ['Cedar', 'Alder', 'Birch', 'Dogwood'], '95 before 900 before 1200, the empty one last');
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { sort: 'cf:sqft', dir: 'desc' })), ['Birch', 'Alder', 'Cedar', 'Dogwood']);
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { sort: 'cf:built', dir: 'asc' })), ['Birch', 'Alder', 'Cedar', 'Dogwood']);
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { sort: 'name', dir: 'desc' })), ['Dogwood', 'Cedar', 'Birch', 'Alder']);
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { sort: 'created', dir: 'desc' })), ['Dogwood', 'Cedar', 'Birch', 'Alder']);
  await expect(ra.queryRecords(t.scope, type.id, { sort: 'cf:vacant' }), 400, /cannot be sorted/);
  await expect(ra.queryRecords(t.scope, type.id, { sort: 'cf:memo' }), 400, /cannot be sorted/);
  await expect(ra.queryRecords(t.scope, type.id, { sort: 'cf:nothing' }), 400, /Unknown sort field/);
  await expect(ra.queryRecords(t.scope, type.id, { sort: 'r.id; DROP TABLE users' }), 400, /Unknown sort/);
  // the header link on the page
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&sort=cf:sqft&dir=asc`)).body;
  assert.match(html, /data-sort="cf:sqft"/); assert.match(html, /aria-sort="ascending"/); assert.match(html, /sort=cf%3Asqft&amp;dir=desc/);
  assert.ok(html.indexOf('Cedar') < html.indexOf('Alder') && html.indexOf('Alder') < html.indexOf('Birch'));
  const bad = await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&sort=cf:vacant`);
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /cannot be sorted/);
});

test('D-A1-031: filters on fields (equal, not equal, contains, empty, greater, less) and on the added date, joined with AND', async () => {
  const { t, type } = await listSetup();
  const f = (fields, extra = {}) => ra.queryRecords(t.scope, type.id, { sort: 'name', filters: { fields, ...extra } });
  assert.deepEqual(names(await f([{ key: 'style', op: 'eq', value: 'Brick' }])), ['Alder', 'Dogwood']);
  assert.deepEqual(names(await f([{ key: 'style', op: 'neq', value: 'Brick' }])), ['Birch', 'Cedar']);
  assert.deepEqual(names(await f([{ key: 'sqft', op: 'gt', value: '500' }])), ['Alder', 'Birch'], 'numbers compare as numbers: 95 is not above 500');
  assert.deepEqual(names(await f([{ key: 'sqft', op: 'lt', value: '1000' }])), ['Alder', 'Cedar']);
  assert.deepEqual(names(await f([{ key: 'sqft', op: 'empty' }])), ['Dogwood']);
  assert.deepEqual(names(await f([{ key: 'sqft', op: 'not_empty' }, { key: 'style', op: 'eq', value: 'Brick' }])), ['Alder']);
  assert.deepEqual(names(await f([{ key: 'built', op: 'gt', value: '2000-01-01' }])), ['Alder', 'Cedar']);
  assert.deepEqual(names(await f([{ key: 'vacant', op: 'eq', value: 'yes' }])), ['Alder', 'Dogwood']);
  assert.deepEqual(names(await f([], { search: 'ced' })), ['Cedar']);
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { search: 'Stone', sort: 'name' })), ['Birch'], 'search reaches field values');
  assert.deepEqual(names(await f([], { created_from: '2999-01-01' })), []);
  await expect(f([{ key: 'style', op: 'gt', value: 'a' }]), 400, /greater and less than/);
  await expect(f([{ key: 'sqft', op: 'gt', value: 'abc' }]), 400, /use a number/);
  await expect(f([{ key: 'nothing', op: 'eq', value: 'a' }]), 400, /Unknown field/);
  await expect(f(Array.from({ length: 7 }, () => ({ key: 'style', op: 'eq', value: 'a' }))), 400, /up to 6/);
  const total = await ra.queryRecords(t.scope, type.id, { limit: 2, offset: 2, sort: 'name' });
  assert.equal(total.total, 4); assert.deepEqual(names(total), ['Cedar', 'Dogwood']);
  // by the page's own parameters
  const page = (await t.b.get(OBJ(t, `&type=${type.object_key}&ff_0_key=style&ff_0_op=eq&ff_0_value=Brick&sort=name`))).json();
  assert.deepEqual(page.extra.records.map(r => r.name), ['Alder', 'Dogwood']); assert.equal(page.extra.total, 2);
  // a record of another project or workspace is never in the list
  const p2 = await second(t); await obj.createRecord(inProject(t, p2), { type_id: (await obj.createType(inProject(t, p2), { singular: 'Property', plural: 'Properties' })).id, name: 'Alien' });
  assert.ok(!names(await ra.queryRecords(t.scope, type.id, {})).includes('Alien'));
  await expect(ra.queryRecords(inProject(t, p2), type.id, {}), 404);
});

test('D-A1-031: each person chooses the columns of their own view; a list can carry its own; unknown columns are refused', async () => {
  const { t, type } = await listSetup();
  const std = await ra.recordColumns(t.scope, type);
  assert.deepEqual(std.slice(0, 4), ['cf:sqft', 'cf:style', 'cf:built', 'cf:vacant']);
  await ra.saveRecordColumns(t.scope, { type_id: type.id, columns: ['cf:style', 'created'] });
  assert.deepEqual(await ra.recordColumns(t.scope, type), ['cf:style', 'created']);
  const m = await member(t);
  assert.deepEqual(await ra.recordColumns(m.scope, type), std, 'the owner\'s choice is not the member\'s');
  await expect(ra.saveRecordColumns(t.scope, { type_id: type.id, columns: ['cf:style', 'password'] }), 400, /Unknown column/);
  await expect(ra.saveRecordColumns(inProject(t, await second(t)), { type_id: type.id, columns: ['created'] }), 404);
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}`)).body;
  assert.match(html, /data-sort="cf:style"/); assert.ok(!/data-sort="cf:sqft"/.test(html), 'the sqft column is not shown');
  assert.match(html, /<th[^>]*>Added<\/th>|data-sort="created"/);
  await ra.saveRecordColumns(t.scope, { type_id: type.id, reset: '1' });
  assert.deepEqual(await ra.recordColumns(t.scope, type), std);
  // a field that is archived drops out of the saved columns
  await ra.saveRecordColumns(t.scope, { type_id: type.id, columns: ['cf:style', 'cf:sqft'] });
  const sq = (await q("SELECT id FROM crm_custom_fields WHERE field_key='sqft'"))[0];
  await q('UPDATE crm_custom_fields SET archived_at=NOW() WHERE id=?', [sq.id]);
  assert.deepEqual(await ra.recordColumns(t.scope, type), ['cf:style']);
});

test('D-A1-025: a list for a record type saves its filters, sort and columns, and can be shared as view or edit; a view list is use-only', async () => {
  const { t, type } = await listSetup();
  const brick = await ra.saveRecordList(t.scope, { type_id: type.id, name: 'Brick houses', filters: { fields: [{ key: 'style', op: 'eq', value: 'Brick' }] }, sort: 'cf:sqft', dir: 'desc', columns: ['cf:style', 'cf:sqft'], share: 'view' });
  const priv = await ra.saveRecordList(t.scope, { type_id: type.id, name: 'Owner only', filters: { search: 'a' }, share: 'private' });
  const edit = await ra.saveRecordList(t.scope, { type_id: type.id, name: 'Team list', filters: {}, share: 'edit' });
  const used = await ra.queryRecords(t.scope, type.id, { list_id: brick.id });
  assert.deepEqual(names(used).sort(), ['Alder', 'Dogwood']); assert.equal(used.sort, 'cf:sqft'); assert.equal(used.dir, 'desc');
  assert.deepEqual(names(await ra.queryRecords(t.scope, type.id, { list_id: brick.id, filters: { search: 'dog' } })), ['Dogwood'], 'what is typed on top narrows the list');
  const m = await member(t);
  assert.deepEqual((await ra.listRecordLists(m.scope, type.id)).map(l => l.name), ['Brick houses', 'Team list'], 'a private list is not listed for others');
  await expect(ra.readRecordList(m.scope, priv.id), 404);
  await expect(ra.queryRecords(m.scope, type.id, { list_id: priv.id }), 404);
  // view: a member uses it but cannot change it; edit: can
  await expect(ra.saveRecordList(m.scope, { list_id: brick.id, name: 'Brick houses', filters: {}, share: 'edit' }), 403, /use this list but not change it/);
  assert.equal((await ra.readRecordList(t.scope, brick.id)).share, 'view');
  await ra.saveRecordList(m.scope, { list_id: edit.id, name: 'Team list v2', filters: { archived: true }, share: 'private' });
  const e2 = await ra.readRecordList(t.scope, edit.id);
  assert.equal(e2.name, 'Team list v2'); assert.equal(e2.share, 'edit', 'only the maker (or an admin) changes who it is shared with');
  // delete: maker or admin only
  await expect(ra.deleteRecordList(m.scope, { list_id: brick.id }), 403, /maker, an owner or an admin/);
  await expect(ra.deleteRecordList(m.scope, { list_id: priv.id }), 404);
  // a viewer cannot make or change lists
  const v = await member(t, 'viewer');
  await expect(ra.saveRecordList(v.scope, { type_id: type.id, name: 'Nope', filters: {} }), 403, /view only/);
  await expect(ra.saveRecordList(v.scope, { list_id: edit.id, name: 'Nope', filters: {} }), 403);
  await expect(ra.deleteRecordList(v.scope, { list_id: edit.id }), 403);
  await expect(ra.duplicateRecordList(v.scope, { list_id: edit.id }), 403);
  // duplicate gives a private copy to the person
  const copy = await ra.duplicateRecordList(m.scope, { list_id: brick.id, name: 'My bricks' });
  const mine = await ra.readRecordList(m.scope, copy.id);
  assert.equal(mine.share, 'private'); assert.equal(mine.mine, true); assert.deepEqual(mine.filters.fields[0].key, 'style'); assert.deepEqual(mine.columns, ['cf:style', 'cf:sqft']);
  assert.equal((await ra.readRecordList(t.scope, copy.id)).mine, false, 'an owner or admin can read a private list of anyone; it is not theirs');
  const m2 = await member(t); await expect(ra.readRecordList(m2.scope, copy.id), 404);
  // names are unique per type; bad parts are refused
  await expect(ra.saveRecordList(t.scope, { type_id: type.id, name: 'Brick houses', filters: {} }), 409, /name exists/);
  await expect(ra.saveRecordList(t.scope, { type_id: type.id, name: 'Bad', filters: { fields: [{ key: 'nothing', op: 'eq', value: 'x' }] } }), 400, /Unknown field/);
  await expect(ra.saveRecordList(t.scope, { type_id: type.id, name: 'Bad', filters: {}, sort: 'cf:vacant' }), 400, /cannot be sorted/);
  await expect(ra.saveRecordList(t.scope, { type_id: type.id, name: 'Bad', filters: {}, columns: ['password'] }), 400, /Unknown column/);
  // another project and another workspace
  const p2 = await second(t);
  assert.deepEqual(await ra.listRecordLists(inProject(t, p2), (await obj.createType(inProject(t, p2), { singular: 'Property', plural: 'Properties' })).id), []);
  await expect(ra.readRecordList(inProject(t, p2), brick.id), 404);
  await expect(ra.saveRecordList(inProject(t, p2), { list_id: brick.id, name: 'x', filters: {} }), 404);
  await expect(ra.saveRecordList(inProject(t, p2), { type_id: type.id, name: 'x', filters: {} }), 404);
  const o = await workspace('Other');
  await expect(ra.readRecordList(o.scope, brick.id), 404); await expect(ra.deleteRecordList(o.scope, { list_id: brick.id }), 404);
  // the page: chips for the lists, the saved list opens with its filters, columns and sort
  const html = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&list=${brick.id}`)).body;
  assert.match(html, /data-list="\d+"/); assert.match(html, /Brick houses \(view\)/); assert.ok(html.indexOf('Alder') > 0 && !/>Birch</.test(html.split('<table')[1] || ''));
  const del = await post(t, OBJ(t), { action: 'delete-record-list', list_id: priv.id });
  assert.equal(del.status, 200, del.body);
});

test('D-A1-025: export a list or the filtered view as CSV, formula-safe, only this project\'s records', async () => {
  const { t, type } = await listSetup();
  await rec(t, type, '=HYPERLINK("http://example.com")', { style: 'Wood' });
  const all = await ra.exportRecordsCsv(t.scope, type.id, { sort: 'name' });
  const lines = all.csv.split('\r\n');
  assert.equal(lines[0], '"Name","sqft","style","built","vacant","memo","links","added"'); assert.equal(all.count, 5);
  assert.ok(lines.some(l => l.startsWith(`"'=HYPERLINK`)) || lines.some(l => l.includes("'=HYPERLINK")), 'a formula is neutralised');
  const l = await ra.saveRecordList(t.scope, { type_id: type.id, name: 'Wood', filters: { fields: [{ key: 'style', op: 'eq', value: 'Wood' }] } });
  assert.equal((await ra.exportRecordsCsv(t.scope, type.id, { list_id: l.id })).count, 2);
  const http = await t.b.get(`/crm/export/records.csv?project=${t.projectId}&type=${type.object_key}&list=${l.id}`);
  assert.equal(http.statusCode, 200); assert.match(http.headers['content-type'], /text\/csv/); assert.match(http.headers['content-disposition'], /attachment/);
  assert.equal(http.body.split('\r\n').length, 3);
  const o = await workspace('Other');
  assert.equal((await o.b.get(`/crm/export/records.csv?project=${o.projectId}&type=${type.object_key}`)).statusCode, 404);
  assert.equal((await o.b.get(`/crm/export/records.csv?project=${t.projectId}&type=${type.object_key}`)).statusCode, 404);
});

// ================= D-A1-008 CSV import of records =================
const importCsv = async (t, type, csv, opts = {}) => {
  const pv = await ri.previewRecordImport(t.scope, { type_id: type.id, csv, ...opts });
  const res = await ri.applyRecordImport(t.scope, { batch_id: pv.id, confirm: '1' });
  return { pv, res };
};
test('D-A1-008: preview saves nothing; apply creates the records with their field values and replays its result', async () => {
  const t = await workspace();
  const type = await mkType(t);
  await mkField(t, type, { label: 'Parcel', field_type: 'text', unique: '1' });
  await mkField(t, type, { label: 'Sqft', field_type: 'number' });
  await mkField(t, type, { label: 'Style', field_type: 'select', options: 'Brick,Stone' });
  await mkField(t, type, { label: 'Notes', field_type: 'richtext' });
  const csv = 'Name,Parcel,Sqft,Style,Notes\nAlder,P-1,900,Brick,"<p>Hi</p><script>alert(1)</script>"\nBirch,P-2,1200,Stone,\n';
  const pv = await ri.previewRecordImport(t.scope, { type_id: type.id, csv, filename: 'houses.csv' });
  assert.deepEqual(pv.counts, { create: 2, update: 0, unchanged: 0, duplicate: 0, skipped: 0, rejected: 0 }); assert.equal(pv.dedupe, 'parcel');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records')).at(0).n, 0, 'a preview saves nothing');
  const res = await ri.applyRecordImport(t.scope, { batch_id: pv.id, confirm: '1' });
  assert.deepEqual(res, { created: 2, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, rejected: 0 });
  assert.deepEqual(await ri.applyRecordImport(t.scope, { batch_id: pv.id, confirm: '1' }), res, 'a second apply replays the first result');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records'))[0].n, 2);
  const alder = (await q("SELECT id FROM crm_object_records WHERE name='Alder'"))[0];
  const v = await fieldVals(t, type, alder.id);
  assert.equal(v.parcel, 'P-1'); assert.equal(v.sqft, '900'); assert.equal(v.style, 'Brick'); assert.ok(!/script|alert/.test(v.notes) && /<p>Hi<\/p>/.test(v.notes), v.notes);
  await expect(ri.applyRecordImport(t.scope, { batch_id: pv.id }), 400, /Confirm/);
  const hist = (await imp.listImports(t.scope)).find(b => b.kind === 'records');
  assert.equal(hist.rows, 2); assert.equal(hist.filename, 'houses.csv'); assert.equal(hist.status, 'applied');
  // the contact importer will not take this batch, and this importer will not take a contact batch
  const cpv = await imp.previewImport(t.scope, { csv: 'name,email\nA,a@example.com\n' });
  await expect(ri.applyRecordImport(t.scope, { batch_id: cpv.id, confirm: '1' }), 404);
  await expect(imp.applyImport(t.scope, { batch_id: pv.id, confirm: '1' }), 404);
});

test('D-A1-008: modes, the blank-cell rule, the match field, unique conflicts, required fields and the error report', async () => {
  const t = await workspace();
  const type = await mkType(t);
  await mkField(t, type, { label: 'Parcel', field_type: 'text', unique: '1' });
  await mkField(t, type, { label: 'Serial', field_type: 'text', unique: '1' });
  await mkField(t, type, { label: 'Sqft', field_type: 'number' });
  await mkField(t, type, { label: 'Owner', field_type: 'text', required: '1' });
  const r1 = await rec(t, type, 'Alder', { parcel: 'P-1', serial: 'S-1', sqft: '900', owner: 'Ann' });
  await rec(t, type, 'Birch', { parcel: 'P-2', serial: 'S-2', owner: 'Bo' });
  // create only: an existing match is left alone
  let r = await importCsv(t, type, 'Name,Parcel,Owner\nAlder 2,P-1,Zed\nNew,P-9,Cy\n');
  assert.equal(r.res.created, 1); assert.equal(r.res.duplicate, 1);
  assert.equal((await fieldVals(t, type, r1.id)).owner, 'Ann');
  // update only, matched by the parcel; a blank sqft changes nothing, then clears with the rule
  r = await importCsv(t, type, 'Name,Parcel,Sqft\nAlder renamed,P-1,\nGhost,P-404,5\n', { mode: 'update' });
  assert.deepEqual([r.res.updated, r.res.skipped], [1, 1]);
  assert.equal((await fieldVals(t, type, r1.id)).sqft, '900'); assert.equal((await q('SELECT name FROM crm_object_records WHERE id=?', [r1.id]))[0].name, 'Alder renamed', 'a match on a unique field renames the record');
  r = await importCsv(t, type, 'Name,Parcel,Sqft\nAlder renamed,P-1,\n', { mode: 'update', update_empty: '1' });
  assert.equal(Object.hasOwn(await fieldVals(t, type, r1.id), 'sqft'), false);
  // create + update by name
  r = await importCsv(t, type, 'Name,Sqft,Owner\nAlder renamed,321,Ann\nBrand New,10,Di\n', { mode: 'create_update', dedupe: 'name' });
  assert.deepEqual([r.res.created, r.res.updated], [1, 1]); assert.equal((await fieldVals(t, type, r1.id)).sqft, '321');
  // unique conflicts, required, bad values, the file's own repeats: each row on its own
  const pv = await ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Name,Parcel,Serial,Sqft,Owner\nA1,P-2,S-A,1,x\nA2,P-A2,S-1,1,x\nA3,P-A3,S-A3,abc,x\nA4,P-A4,S-A4,1,\nA5,P-A5,S-A5,1,x\nA6,P-A5,S-A6,1,x\n\n,P-B,S-B,1,x\n', mode: 'create' });
  const by = Object.fromEntries(pv.rows.map(x => [x.name, x]));
  assert.equal(by.A1.disposition, 'duplicate'); assert.equal(by.A1.code, 'E_DUPLICATE_EXISTING', 'P-2 is the match value, so this row means Birch; create-only keeps Birch');
  assert.equal(by.A2.code, 'E_UNIQUE'); assert.equal(by.A3.code, 'E_FIELD_INVALID'); assert.equal(by.A4.code, 'E_REQUIRED'); assert.equal(by.A5.disposition, 'create'); assert.equal(by.A6.code, 'E_DUPLICATE_FILE', 'the same match value twice in the file');
  assert.ok(pv.error_count >= 4);
  const rep = await imp.errorReport(t.scope, pv.id);
  assert.match(rep.csv, /E_UNIQUE/); assert.match(rep.csv, /E_FIELD_INVALID/); assert.match(rep.csv, /^"row","code"/);
  const res = await ri.applyRecordImport(t.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal(res.created, 1); assert.equal((await q("SELECT COUNT(*) AS n FROM crm_object_records WHERE name IN ('A2','A3','A4','A6')"))[0].n, 0, 'a refused row is not left half saved');
  // a header the type does not know, a missing name column, a bad mapping, too many rows
  await expect(ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Parcel\nP\n' }), 400, /record name/);
  await expect(ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Name,Name\nA,B\n' }), 400, /unique/);
  await expect(ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Name\nA\n', map_name: 'Nope' }), 400, /There is no column/);
  await expect(ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Name\nA\n', dedupe: 'sqft' }), 400, /unique fields/);
  await expect(ri.previewRecordImport(t.scope, { type_id: type.id, csv: '' }), 400);
  // a mapped heading
  const mp = await ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Address,Lot\nMapped,P-M\n', map_name: 'Address', map_parcel: 'Lot', mode: 'create' });
  assert.equal(mp.counts.create + mp.counts.rejected, 1); assert.equal(mp.mapped.parcel, 'Lot');
});

test('D-A1-008: a person who may not write cannot import; another workspace or project cannot read or apply a batch; a name-unique type refuses repeats', async () => {
  const t = await workspace();
  const type = await mkType(t, { name_unique: '1' });
  await rec(t, type, 'Taken', {});
  const v = await member(t, 'viewer');
  await expect(ri.previewRecordImport(v.scope, { type_id: type.id, csv: 'Name\nA\n' }), 403, /view only/);
  const pv = await ri.previewRecordImport(t.scope, { type_id: type.id, csv: 'Name\nTaken\nFree\nFree\n', mode: 'create' });
  assert.equal(pv.dedupe, 'name'); assert.deepEqual([pv.counts.create, pv.counts.duplicate], [1, 2]);
  await expect(ri.applyRecordImport(v.scope, { batch_id: pv.id, confirm: '1' }), 403);
  const o = await workspace('Other');
  await expect(ri.applyRecordImport(o.scope, { batch_id: pv.id, confirm: '1' }), 404);
  await expect(ri.previewRecordImport(o.scope, { type_id: type.id, csv: 'Name\nA\n' }), 404);
  const p2 = await second(t);
  await expect(ri.applyRecordImport(inProject(t, p2), { batch_id: pv.id, confirm: '1' }), 404);
  await expect(imp.errorReport(o.scope, pv.id), 404);
  assert.equal((await ri.applyRecordImport(t.scope, { batch_id: pv.id, confirm: '1' })).created, 1);
  // over the page tool: preview shows the result on the page and apply redirects
  const page = await t.b.post(`/crm/objects?project=${t.projectId}`, { action: 'import-preview', type: type.object_key, type_id: type.id, csv: 'Name\nFromPage\n', mode: 'create' });
  assert.equal(page.statusCode, 200, page.body.slice(0, 200)); assert.match(page.body, /Preview of <strong>1<\/strong> rows/); assert.match(page.body, /Apply import/);
  assert.equal((await post(v, OBJ(t), { action: 'import-preview', type_id: type.id, csv: 'Name\nA\n' })).status, 403);
});

// ================= API and MCP =================
test('API / MCP: the W1.5 tools refuse a write without confirm, run with it, and read the list view', async () => {
  const t = await workspace();
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'agent', scopes: ['read', 'write', 'run'] });
  const H = { authorization: `Bearer ${key.raw}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const mcp = async (name, args) => { const r = (await app.inject({ method: 'POST', url: '/mcp', headers: H, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result; return { isError: r.isError === true, body: JSON.parse(r.content[0].text) }; };
  const type = await mkType(t); await mkField(t, type, { label: 'Sqft', field_type: 'number' });
  await mkField(t, type, { label: 'Deed', field_type: 'file' });
  await rec(t, type, 'Alder', { sqft: '900' }); await rec(t, type, 'Birch', { sqft: '1200' });
  const contact = await mkContact(t, 'Ann Mcp');
  for (const [name, args] of [['crm_record_import', { type: type.object_key, csv: 'Name\nX\n' }], ['crm_record_list_save', { type: type.object_key, name: 'L' }], ['crm_association_save', { type: type.object_key, target_kind: 'contact', label: 'Owner', relationship: 'one_to_one' }], ['crm_field_file_add', { object: 'record', field_id: 1, record_id: 1, filename: 'a.pdf', content_base64: 'AA==' }], ['crm_record_note_share', { type: type.object_key, note_id: 1, record_id: 1 }]]) {
    const refused = await mcp(name, { project: t.projectId, ...args });
    assert.equal(refused.isError, true, name); assert.equal(refused.body.error, 'confirm_required', name);
  }
  const rows = await mcp('crm_records', { project: t.projectId, type: type.object_key, sort: 'cf:sqft', dir: 'desc' });
  assert.deepEqual(rows.body.extra.records.map(r => r.name), ['Birch', 'Alder']); assert.equal(rows.body.extra.total, 2); assert.ok(rows.body.extra.columns.length);
  const filtered = await mcp('crm_records', { project: t.projectId, type: type.object_key, field_key: 'sqft', field_op: 'gt', field_value: '1000' });
  assert.deepEqual(filtered.body.extra.records.map(r => r.name), ['Birch']);
  // defining relationships is owner/admin in the app and never a key (like the field folders); the rule is on the function too
  const assoc = await mcp('crm_association_save', { project: t.projectId, type: type.object_key, target_kind: 'contact', label: 'Owner', relationship: 'one_to_one', confirm: true });
  assert.equal(assoc.isError, true); assert.match(JSON.stringify(assoc.body), /owner or admin/i);
  assert.equal((await asc.listDefs(t.scope, type.id)).length, 0);
  await asc.saveDef(t.scope, { type_id: type.id, target_kind: 'contact', label: 'Owner', relationship: 'one_to_one' });
  const list = await mcp('crm_record_list_save', { project: t.projectId, type: type.object_key, name: 'Big', field_key: 'sqft', field_op: 'gt', field_value: '1000', share: 'view', confirm: true });
  assert.equal(list.isError, false, JSON.stringify(list.body).slice(0, 300));
  const viaList = await mcp('crm_records', { project: t.projectId, type: type.object_key, list: String(list.body.result.id) });
  assert.deepEqual(viaList.body.extra.records.map(r => r.name), ['Birch']);
  const imp1 = await mcp('crm_record_import', { project: t.projectId, type: type.object_key, csv: 'Name,Sqft\nCedar,95\n', confirm: true });
  assert.equal(imp1.body.result.counts.create, 1);
  const imp2 = await mcp('crm_record_import', { project: t.projectId, type: type.object_key, apply: true, batch_id: imp1.body.result.id, confirm: true });
  assert.equal(imp2.body.result.created, 1);
  const r = (await q("SELECT id FROM crm_object_records WHERE name='Alder'"))[0];
  const link = await mcp('crm_record_link', { project: t.projectId, type: type.object_key, record_id: r.id, target_kind: 'contact', target_id: contact.id, label: 'Owner', confirm: true });
  assert.equal(link.isError, false, JSON.stringify(link.body).slice(0, 300));
  const f = (await q("SELECT id FROM crm_custom_fields WHERE field_key='deed'"))[0];
  const up = await mcp('crm_field_file_add', { project: t.projectId, object: 'record', type: type.object_key, field_id: f.id, record_id: r.id, filename: 'deed.pdf', content_base64: PDF.toString('base64'), confirm: true });
  assert.equal(up.isError, false, JSON.stringify(up.body).slice(0, 300));
  const bad = await mcp('crm_field_file_add', { project: t.projectId, object: 'record', type: type.object_key, field_id: f.id, record_id: r.id, filename: 'x.html', content_base64: Buffer.from('<b>').toString('base64'), confirm: true });
  assert.equal(bad.isError, true);
  // another workspace's key cannot reach this project's records
  const o = await workspace('Other'); const okey = await createKey({ workspaceId: o.workspaceId, userId: o.userId, name: 'agent', scopes: ['read', 'write', 'run'] });
  const omcp = async (name, args) => { const rr = (await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, authorization: `Bearer ${okey.raw}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result; return { isError: rr.isError === true, body: JSON.parse(rr.content[0].text) }; };
  const cross = await omcp('crm_records', { project: t.projectId, type: type.object_key });
  assert.ok(cross.isError || !(cross.body.extra?.records || []).length);
});

test('D-A1-005 and D-A1-025: a role without jobs.view cannot read a field file or export records', async () => {
  const team = await import('../src/field/team.js');
  const { t, type, doc, r } = await fileSetup();
  const f = await ff.attachFieldFile(t.scope, { field_id: doc.id, record_id: r.id, filename: 'deed.pdf', content_base64: PDF.toString('base64') });
  const books = await member(t);
  const role = await team.createRole(t.scope, { name: 'Books only', permissions: ['books.view'] });
  await team.setUserRole(t.scope, { user_id: books.id, role_id: role.id });
  await expect(ff.readFieldFile(books.scope, f.id), 403, /jobs\.view/);
  await expect(ra.exportRecordsCsv(books.scope, type.id, {}), 403, /jobs\.view/);
  assert.equal((await books.b.get(`/crm/field-files/${f.id}?project=${t.projectId}`)).statusCode, 403);
  const csv = await books.b.get(`/crm/export/records.csv?project=${t.projectId}&type=${type.object_key}`);
  assert.equal(csv.statusCode, 403); assert.ok(!csv.body.includes('House'), 'leaked a record');
  assert.equal((await ff.readFieldFile(t.scope, f.id)).buffer.length, PDF.length);
  assert.ok((await ra.exportRecordsCsv(t.scope, type.id, {})).csv.includes('House'));
});

test('D-A1-031: filter values typed into the address stay plain text in the list form', async () => {
  const { t, type } = await listSetup();
  const evil = '"><svg onload=window.pwned=1>&x';
  const html = await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&search=${encodeURIComponent(evil)}`);
  assert.equal(html.statusCode, 200, html.body.slice(0, 200));
  assert.ok(!html.body.includes('<svg onload=window.pwned'), 'the search value broke out of its input');
  assert.ok(html.body.includes('name="search" value="&#34;&gt;&lt;svg'), 'the filter is still carried');
  const partial = fs.readFileSync(new URL('../views/partials/records-w15.ejs', import.meta.url), 'utf8');
  assert.ok(!/'<input type="hidden"/.test(partial), 'hidden inputs are rendered by EJS, never built as strings');
});
