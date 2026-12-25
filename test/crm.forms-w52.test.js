// GHL parity W5.2: form analytics, notification and auto-reply drafts, consent audit, submissions CSV and the filtered submissions API. Needs the test
// database. Every new read and write is checked against a second workspace and a second project of the same workspace.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, grantTestApps } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { projectName = 'Brand' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, projectName, `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '', project = projectId) => `/crm/${tool}?format=json&project=${project}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const get = (tool, extra = '', project = projectId) => b.get(url(tool, extra, project));
  const act = (tool, payload, project = projectId) => b.post(url(tool, '', project), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const addProject = async (name) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}.${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, b, read, get, act, must, addProject };
}
const JSON_ACCEPT = { accept: 'application/json' };
const asObj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const submit = (path, body, browser = createBrowser(app)) => browser.post(path, { request_key: randomUUID(), ...body }, JSON_ACCEPT);
const sid = () => randomBytes(16).toString('hex');
const ev = (token, body) => app.inject({ method: 'POST', url: `/f/${token}/e`, payload: body });
const events = (formId) => q('SELECT * FROM crm_form_events WHERE form_id=? ORDER BY id', [formId]);
async function newForm(a, type, title, fields, extra = {}) {
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const f = await a.must('lead-forms', { action: 'create', title, stage_id: stage, form_type: type });
  await a.must('lead-forms', { action: 'update', form_id: f.id, title, stage_id: stage, locale: 'en', thank_you: 'Thanks, we got it.', fields: JSON.stringify(fields), ...extra });
  return { ...f, stage };
}
const stats = async (a, extra = '') => (await a.read('lead-forms', `&tab=analytics${extra}`)).extra.stats;

test('page events: counted once per page load, step numbers checked, nothing personal stored, a paused form records nothing (GHL-706)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text', step: 2 }]);
  const s1 = sid();
  assert.equal((await ev(f.token, { sid: s1, kind: 'view' })).statusCode, 204);
  await ev(f.token, { sid: s1, kind: 'view' }); // a repeat is a no-op
  await ev(f.token, { sid: s1, kind: 'start' });
  await ev(f.token, { sid: s1, kind: 'step', step: 2 });
  await ev(f.token, { sid: s1, kind: 'step', step: 7 }); // the form has no step 7
  await ev(f.token, { sid: s1, kind: 'submit' }); // only the server records a submit
  await ev(f.token, { sid: 'nope', kind: 'view' });
  await ev(f.token, { sid: s1, kind: 'view', email: 'x@rankhub-fixtures.com', name: 'X' });
  const rows = await events(f.id);
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.step}`), ['view:0', 'start:0', 'step:2']);
  assert.ok(rows.every((r) => Object.keys(r).every((k) => !/email|name|ip|answer/i.test(k))), 'no personal column exists');
  // a garbage token, a bad body and a form that is not live all answer 204 and store nothing
  assert.equal((await ev('a'.repeat(64), { sid: sid(), kind: 'view' })).statusCode, 204);
  assert.ok([204, 400].includes((await app.inject({ method: 'POST', url: `/f/${f.token}/e`, payload: 'not json', headers: { 'content-type': 'application/json' } })).statusCode), 'a malformed body is refused or ignored');
  await a.must('lead-forms', { action: 'activate', form_id: f.id, active: '0' });
  await ev(f.token, { sid: sid(), kind: 'view' });
  assert.equal((await events(f.id)).length, 3);
});

test('page events: closed or not-yet-open forms record nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Seasonal', [{ key: 'a', label: 'A', type: 'text' }]);
  await q('UPDATE crm_forms SET closes_at=? WHERE id=?', [new Date(Date.now() - 1000), f.id]);
  await ev(f.token, { sid: sid(), kind: 'view' });
  assert.equal((await events(f.id)).length, 0);
});

test('the public page loads the analytics script, the preview does not, and the page id rides on the submit (GHL-706)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'a', label: 'A', type: 'text' }]);
  assert.match((await createBrowser(app).get(`/f/${f.token}`)).body, /crm-form-stats\.js/);
  const prev = await a.b.get(`/crm/forms/preview/${f.id}?project=${a.projectId}`);
  assert.doesNotMatch(prev.body, /crm-form-stats\.js/, 'a preview is never counted');
  const stat = await createBrowser(app).get('/static/crm-form-stats.js');
  assert.equal(stat.statusCode, 200); assert.doesNotMatch(stat.body, /\.value\b.*email|answers/i);
  // a JSON post may carry the page id; any other stray key is still refused
  const s1 = sid(); await ev(f.token, { sid: s1, kind: 'view' });
  assert.equal((await submit(`/f/${f.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { a: 'x' }, sid: s1 })).statusCode, 200);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: {}, extra: 'x' })).statusCode, 400);
  assert.deepEqual((await events(f.id)).map((r) => r.kind), ['view', 'submit']);
});

test('analytics: views, starts, submissions, completion, time to complete and per-step drop-off (GHL-706)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text', step: 2 }, { key: 'c', label: 'C', type: 'text', step: 3 }]);
  const ids = [sid(), sid(), sid(), sid()];
  for (const s of ids) await ev(f.token, { sid: s, kind: 'view' });
  for (const s of ids.slice(0, 3)) await ev(f.token, { sid: s, kind: 'start' });
  for (const s of ids.slice(0, 2)) await ev(f.token, { sid: s, kind: 'step', step: 2 });
  await ev(f.token, { sid: ids[0], kind: 'step', step: 3 });
  await q('UPDATE crm_form_events SET created_at=? WHERE form_id=? AND kind=?', [new Date(Date.now() - 60000), f.id, 'view']);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { a: '1', b: '2', c: '3' }, sid: ids[0] })).statusCode, 200);
  const st = (await stats(a)).forms.find((x) => x.form_id === f.id);
  assert.equal(st.views, 4); assert.equal(st.starts, 3); assert.equal(st.submissions, 1);
  assert.equal(st.completion_rate, 25); assert.equal(st.start_rate, 75);
  assert.ok(st.avg_seconds >= 59 && st.avg_seconds <= 70, `avg ${st.avg_seconds}`);
  assert.deepEqual(st.steps.map((s) => [s.step, s.reached]), [[1, 4], [2, 2], [3, 1]]);
  assert.equal(st.steps[1].dropped, 2);
  // one form, and a window that excludes everything
  assert.equal((await stats(a, `&form=${f.id}`)).forms.length, 1);
  await q('UPDATE crm_form_events SET created_at=?', [new Date(Date.now() - 40 * 86400000)]);
  assert.equal((await stats(a, '&days=7')).forms[0].views, 0);
  assert.equal((await stats(a, '&days=90')).forms[0].views, 4);
  // the page itself renders for a person
  const html = await a.b.get(`/crm/forms?project=${a.projectId}&tab=analytics`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /data-form-analytics/); assert.match(html.body, /Where visitors leave/);
});

test('analytics: another workspace and another project of the same workspace see none of it (isolation)', async () => {
  const a = await tenant('owner-a@example.com');
  const other = await tenant('owner-b@example.com');
  const second = await a.addProject('Second');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'a', label: 'A', type: 'text' }]);
  await ev(f.token, { sid: sid(), kind: 'view' });
  assert.equal((await stats(a)).forms[0].views, 1);
  assert.deepEqual((await stats(other)).forms, []);
  const r = await other.get('lead-forms', `&tab=analytics&form=${f.id}`); assert.deepEqual(r.json().extra.stats.forms, [], 'naming our form shows nothing');
  // the same login, another project of the same workspace
  const sibling = await a.get('lead-forms', '&tab=analytics', second); assert.equal(sibling.statusCode, 200); assert.deepEqual(sibling.json().extra.stats.forms, []);
  const siblingForm = await a.get('lead-forms', `&tab=analytics&form=${f.id}`, second); assert.deepEqual(siblingForm.json().extra.stats.forms, []);
});

test('notifications: addresses and auto-reply are validated, saved per form, and a submission makes DRAFTS only (GHLD-17)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'msg', label: 'Message', type: 'textarea' }]);
  for (const bad of ['nope', 'a@example.com, b', 'x\r\nBcc: y@example.com', Array.from({ length: 6 }, (_, i) => `u${i}@example.com`).join(',')]) {
    assert.equal((await a.act('lead-forms', { action: 'save-settings', form_id: f.id, notify_emails: bad })).statusCode, 400, bad);
  }
  assert.equal(await one('SELECT COUNT(*) n FROM crm_form_outbox').then((r) => Number(r.n)), 0);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, notify_emails: 'Office@example.com, est@example.com', autoreply_on: '1', autoreply_subject: 'Thanks {{name}}', autoreply_body: 'Hi {{name}}, we got "{{form}}".' });
  const st = asObj((await one('SELECT settings FROM crm_forms WHERE id=?', [f.id])).settings);
  assert.deepEqual(st.notify_emails, ['office@example.com', 'est@example.com']); assert.equal(st.autoreply_on, true);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { msg: 'Leak over the garage' } })).statusCode, 200);
  const out = await q('SELECT * FROM crm_form_outbox ORDER BY id');
  assert.deepEqual(out.map((r) => [r.kind, r.to_email, r.status]), [['notify', 'office@example.com', 'draft'], ['notify', 'est@example.com', 'draft'], ['autoreply', 'ann@rankhub-fixtures.com', 'draft']]);
  assert.match(out[0].body, /Leak over the garage/); assert.equal(out[2].subject, 'Thanks Ann'); assert.match(out[2].body, /Hi Ann, we got "Quote"/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_email_messages WHERE direction="out"').catch(() => ({ n: 0 }))).n), 0, 'nothing is queued for sending');
  // the drafts are listed on the Analytics page, for this workspace only
  assert.equal((await stats(a)).outbox.length, 3);
  const other = await tenant('owner-b@example.com'); assert.deepEqual((await stats(other)).outbox, []);
  // a form with none set makes none; turning the reply off stops it
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, notify_emails: ' ', autoreply_on: '0' });
  await submit(`/f/${f.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: {} });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_outbox')).n), 3);
  // another workspace cannot change this form's notifications
  const r = await other.act('lead-forms', { action: 'save-settings', form_id: f.id, notify_emails: 'evil@example.com' }); assert.equal(r.statusCode, 404);
  assert.equal(asObj((await one('SELECT settings FROM crm_forms WHERE id=?', [f.id])).settings).notify_emails.length, 0);
});

test('consent audit: lists forms without wording and adds a required consent question in bulk (D-A4-081)', async () => {
  const a = await tenant('owner-a@example.com');
  const plain = await newForm(a, 'form', 'Plain', [{ key: 'a', label: 'A', type: 'text' }]);
  const worded = await newForm(a, 'form', 'Worded', [{ key: 'ok', label: 'I agree to the terms', type: 'checkbox' }]);
  const stepped = await newForm(a, 'survey', 'Stepped', [{ key: 'a', label: 'A', type: 'text' }, { key: 'b', label: 'B', type: 'text', step: 2 }]);
  let audit = (await stats(a)).consent;
  assert.equal(audit.missing, 2); assert.equal(audit.forms.find((x) => x.id === worded.id).has_consent, true);
  const r = await a.must('lead-forms', { action: 'add-consent', form_ids: [plain.id, worded.id, stepped.id].join(','), text: 'You may contact me about this request.' });
  assert.deepEqual(r.updated.sort(), [plain.id, stepped.id].sort()); assert.equal(r.skipped[0].id, worded.id);
  const pf = asObj((await one('SELECT fields FROM crm_forms WHERE id=?', [plain.id])).fields);
  assert.deepEqual(pf.map((x) => x.type), ['text', 'consent']); assert.equal(pf[1].required, true); assert.equal(pf[1].label, 'You may contact me about this request.');
  const sf = asObj((await one('SELECT fields FROM crm_forms WHERE id=?', [stepped.id])).fields); assert.equal(sf[2].step, 2, 'goes on the last step');
  assert.equal(asObj((await one('SELECT fields FROM crm_forms WHERE id=?', [worded.id])).fields).length, 1, 'an already worded form is untouched');
  audit = (await stats(a)).consent; assert.equal(audit.missing, 0);
  // a second run changes nothing
  const again = await a.must('lead-forms', { action: 'add-consent', form_ids: String(plain.id) }); assert.deepEqual(again.updated, []);
  // the public form now requires the box
  assert.equal((await submit(`/f/${plain.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { a: 'x' } })).statusCode, 400);
  assert.equal((await submit(`/f/${plain.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { a: 'x', consent: true } })).statusCode, 200);
});

test('consent audit: another workspace, another project and a non-manager cannot touch a form (isolation)', async () => {
  const a = await tenant('owner-a@example.com');
  const other = await tenant('owner-b@example.com');
  const second = await a.addProject('Second');
  const f = await newForm(a, 'form', 'Plain', [{ key: 'a', label: 'A', type: 'text' }]);
  assert.equal((await other.act('lead-forms', { action: 'add-consent', form_ids: String(f.id) })).statusCode, 404);
  assert.equal((await a.act('lead-forms', { action: 'add-consent', form_ids: String(f.id) }, second)).statusCode, 404);
  assert.equal(asObj((await one('SELECT fields FROM crm_forms WHERE id=?', [f.id])).fields).length, 1);
  assert.equal((await a.act('lead-forms', { action: 'add-consent', form_ids: '' })).statusCode, 400);
  assert.equal((await other.get('lead-forms', '&tab=analytics')).json().extra.stats.consent.forms.length, 0);
  // a member (not an owner or admin) of the same workspace is refused
  const member = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, 'member@example.com', 'x', 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(member.insertId, a.workspaceId)}` });
  const r = await mb.post(`/crm/lead-forms?format=json&project=${a.projectId}`, { action: 'add-consent', form_ids: String(f.id) });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(asObj((await one('SELECT fields FROM crm_forms WHERE id=?', [f.id])).fields).length, 1);
});

test('submissions CSV: filters, one column per question, spreadsheet-formula guard, tenant isolation (D-A4-079)', async () => {
  const a = await tenant('owner-a@example.com');
  const other = await tenant('owner-b@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'msg', label: 'Message', type: 'text' }, { key: 'pick', label: 'Pick', type: 'multiselect', options: ['X', 'Y'] }]);
  const g = await newForm(a, 'survey', 'Survey', [{ key: 'msg', label: 'Message', type: 'text' }]);
  await submit(`/f/${f.token}`, { name: '=HYPERLINK("http://evil.example")', email: 'ann@rankhub-fixtures.com', answers: { msg: '@SUM(A1:A2)', pick: ['X', 'Y'] } });
  await submit(`/f/${f.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: { msg: 'plain, with comma' } });
  await submit(`/f/${g.token}`, { name: 'Cy', email: 'cy@rankhub-fixtures.com', answers: { msg: 'survey answer' } });
  const csv = async (extra = '', who = a) => who.b.get(`/crm/export/submissions.csv?project=${who.projectId}${extra}`);
  const all = await csv(); assert.equal(all.statusCode, 200); assert.match(all.headers['content-type'], /text\/csv/);
  assert.match(all.headers['content-disposition'], /submissions\.csv/);
  const lines = all.body.split('\r\n'); assert.equal(lines.length, 4);
  assert.match(lines[0], /^submitted_at,form,name,email,score,result,outcome,Message,Pick$/);
  assert.match(all.body, /"'=HYPERLINK/); assert.match(all.body, /,'@SUM\(A1:A2\)/); assert.match(all.body, /X; Y/); assert.match(all.body, /"plain, with comma"/);
  assert.equal((await csv(`&form=${f.id}`)).body.split('\r\n').length, 3);
  assert.equal((await csv('&type=survey')).body.split('\r\n').length, 2);
  const cy = await one('SELECT id FROM crm_contacts WHERE email=?', ['cy@rankhub-fixtures.com']);
  assert.equal((await csv(`&contact=${cy.id}`)).body.split('\r\n').length, 2);
  assert.equal((await csv('&from=2999-01-01')).body.split('\r\n').length, 1, 'header only');
  assert.equal((await csv('&to=2000-01-01')).body.split('\r\n').length, 1);
  assert.equal((await csv('&from=yesterday')).statusCode, 400);
  assert.equal((await csv('&type=bogus')).statusCode, 400);
  // the same data through JSON (the MCP tool reads it from the Submissions tab)
  const j = (await a.read('lead-forms', '&tab=submissions&export=csv')).extra.exportCsv; assert.equal(j.count, 3); assert.match(j.csv, /submitted_at/);
  // isolation: another workspace gets only its own rows, never ours, even when it names our form or contact
  assert.equal((await csv(`&form=${f.id}`, other)).body.split('\r\n').length, 1);
  assert.equal((await csv(`&contact=${cy.id}`, other)).body.split('\r\n').length, 1);
  assert.equal((await other.read('lead-forms', `&tab=submissions&export=csv&form=${f.id}`)).extra.exportCsv.count, 0);
  // the same login, another project of the same workspace
  const second = await a.addProject('Second');
  assert.equal((await a.b.get(`/crm/export/submissions.csv?project=${second}&form=${f.id}`)).body.split('\r\n').length, 1);
  // a logged-out visitor gets nothing
  assert.notEqual((await createBrowser(app).get(`/crm/export/submissions.csv?project=${a.projectId}`)).statusCode, 200);
});

test('submissions tab filters: contact and date range; the page shows the export form', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'msg', label: 'Message', type: 'text' }]);
  await submit(`/f/${f.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { msg: 'one' } });
  await submit(`/f/${f.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: { msg: 'two' } });
  const bo = await one('SELECT id FROM crm_contacts WHERE email=?', ['bo@rankhub-fixtures.com']);
  assert.equal((await a.read('lead-forms', '&tab=submissions')).extra.submissions.length, 2);
  assert.equal((await a.read('lead-forms', `&tab=submissions&contact=${bo.id}`)).extra.submissions.length, 1);
  assert.equal((await a.read('lead-forms', '&tab=submissions&from=2999-01-01')).extra.submissions.length, 0);
  const html = await a.b.get(`/crm/forms?project=${a.projectId}&tab=submissions`);
  assert.match(html.body, /data-export-submissions/); assert.match(html.body, /\/crm\/export\/submissions\.csv/);
});

test('GHL API: forms/submissions filters by contact and date, pages, and surveys have their own paths; keys never cross workspaces (GHL-707, GHL-712)', async () => {
  async function account(email) {
    const browser = createBrowser(app);
    await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
    await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
    const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
    const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
    const user = await one('SELECT * FROM users WHERE email = ?', [email]);
    await grantTestApps(user.workspace_id, ['crm']);
    const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
    await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
    return { H: { authorization: `Bearer ${key}` }, user, project, browser };
  }
  const call = (H, url) => app.inject({ method: 'GET', url, headers: H });
  const a = await account('ghl-a@example.com'); const b = await account('ghl-b@example.com');
  const L = String(a.project.id);
  const stage = (await a.browser.get(`/crm/pipelines?format=json&project=${L}`)).json().extra.stages[0].id;
  const mk = async (type, title) => {
    const f = (await a.browser.post(`/crm/lead-forms?format=json&project=${L}`, { action: 'create', title, stage_id: stage, form_type: type })).json().result;
    await a.browser.post(`/crm/lead-forms?format=json&project=${L}`, { action: 'update', form_id: f.id, title, stage_id: stage, locale: 'en', thank_you: 'Thanks', fields: JSON.stringify([{ key: 'msg', label: 'Message', type: 'text' }]) });
    return f;
  };
  const form = await mk('form', 'Quote'); const survey = await mk('survey', 'Check');
  await submit(`/f/${form.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { msg: 'one' } });
  await submit(`/f/${form.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: { msg: 'two' } });
  await submit(`/f/${survey.token}`, { name: 'Cy', email: 'cy@rankhub-fixtures.com', answers: { msg: 'three' } });
  const subs = async (H, qs = '') => (await call(H, `/api/v1/ghl/forms/submissions?locationId=${L}${qs}`)).json();
  assert.equal((await subs(a.H)).submissions.length, 3);
  const bo = await one('SELECT id FROM crm_contacts WHERE email=?', ['bo@rankhub-fixtures.com']);
  const byContact = await subs(a.H, `&contactId=${bo.id}`); assert.equal(byContact.submissions.length, 1); assert.equal(byContact.submissions[0].email, 'bo@rankhub-fixtures.com');
  assert.equal((await subs(a.H, '&startAt=2999-01-01')).submissions.length, 0);
  assert.equal((await subs(a.H, `&startAt=2000-01-01&endAt=2999-01-01`)).submissions.length, 3);
  assert.equal((await subs(a.H, `&formId=${form.id}`)).submissions.length, 2);
  assert.equal((await subs(a.H, '&q=cy@')).submissions.length, 1);
  const p1 = await subs(a.H, '&limit=2&page=1'); assert.equal(p1.submissions.length, 2); assert.equal(p1.meta.nextPage, 2); assert.equal(p1.meta.total, 3);
  assert.equal((await subs(a.H, '&limit=2&page=2')).submissions.length, 1);
  assert.equal((await call(a.H, `/api/v1/ghl/forms/submissions?locationId=${L}&startAt=yesterday`)).statusCode, 400);
  // surveys: own list and own submissions, type filter
  const sl = (await call(a.H, `/api/v1/ghl/surveys/?locationId=${L}`)).json(); assert.equal(sl.total, 1); assert.equal(sl.surveys[0].name, 'Check'); assert.equal(sl.surveys[0].type, 'survey');
  const ss = (await call(a.H, `/api/v1/ghl/surveys/submissions?locationId=${L}`)).json(); assert.equal(ss.submissions.length, 1); assert.equal(ss.submissions[0].email, 'cy@rankhub-fixtures.com');
  assert.equal((await subs(a.H, '&type=survey')).submissions.length, 1);
  assert.equal((await call(a.H, `/api/v1/ghl/forms/?locationId=${L}&type=form`)).json().total, 1);
  // another workspace's key sees none of it and cannot name our location
  const own = String(b.project.id);
  const mine = (await call(b.H, `/api/v1/ghl/forms/submissions?locationId=${own}&formId=${form.id}`)).json(); assert.equal(mine.submissions.length, 0);
  assert.equal((await call(b.H, `/api/v1/ghl/forms/submissions?locationId=${own}&contactId=${bo.id}`)).json().submissions.length, 0);
  assert.notEqual((await call(b.H, `/api/v1/ghl/forms/submissions?locationId=${L}`)).statusCode, 200);
  assert.equal((await call(b.H, `/api/v1/ghl/surveys/submissions?locationId=${own}`)).json().submissions.length, 0);
});

test('MCP tools: analytics and export read; notifications and consent are confirmed writes', async () => {
  const { toRestCall } = await import('../src/api/mcp-tools.js');
  const r = toRestCall('crm_form_analytics', { form: 4, days: 7 });
  assert.equal(r.path, '/api/v1/tools/crm/forms'); assert.deepEqual(r.body.params, { tab: 'analytics', form: 4, days: 7 }); assert.equal(r.body.run, undefined);
  const e = toRestCall('crm_form_submissions_export', { form: 4, from: '2026-11-01' });
  assert.deepEqual(e.body.params, { tab: 'submissions', export: 'csv', form: 4, from: '2026-11-01' });
  for (const [name, args, action] of [['crm_form_notifications', { form_id: 4, notify_emails: 'a@example.com' }, 'save-settings'], ['crm_form_add_consent', { form_ids: [4, 5], text: 'x' }, 'add-consent']]) {
    assert.equal(toRestCall(name, args).local.isError, true, `${name} refuses without confirm`);
    const w = toRestCall(name, { ...args, confirm: true }); assert.equal(w.body.action, action); assert.equal(w.body.confirm, true);
  }
  assert.equal(toRestCall('crm_form_notifications', { form_id: 4, notify_emails: '', confirm: true }).body.params.notify_emails, ' ', 'a blank list clears');
});

test('mail drafts follow the submissions rules: own-contacts logins see only their contacts, and no customer view means no drafts (GHLD-17)', async () => {
  const team = await import('../src/field/team.js');
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Quote', [{ key: 'msg', label: 'Message', type: 'text' }]);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, notify_emails: 'o@example.com' });
  await submit(`/f/${f.token}`, { name: 'Ann', email: 'ann@rankhub-fixtures.com', answers: { msg: 'secret one' } });
  await submit(`/f/${f.token}`, { name: 'Bo', email: 'bo@rankhub-fixtures.com', answers: { msg: 'secret two' } });
  const ann = await one('SELECT id FROM crm_contacts WHERE email=?', ['ann@rankhub-fixtures.com']);
  const scope = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  const mk = async (email, permissions) => {
    const m = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, email, 'x', 'member']);
    const role = await team.createRole(scope, { name: `R ${email}`, permissions });
    await team.setUserRole(scope, { user_id: m.insertId, role_id: role.id });
    return { id: Number(m.insertId), b: createBrowser(app, { cookie: `rh_session=${session(m.insertId, a.workspaceId)}` }) };
  };
  const outbox = async (who) => { const r = await who.b.get(`/crm/lead-forms?format=json&project=${a.projectId}&tab=analytics`); assert.equal(r.statusCode, 200, r.body); return r.json().extra.stats.outbox; };
  const all = await mk('viewall@example.com', ['jobs.view']);
  assert.equal((await outbox(all)).length, 2, 'customer view sees every draft');
  const mine = await mk('mine@example.com', ['jobs.view', 'crm.assigned_only']);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [mine.id, ann.id]);
  const rows = await outbox(mine);
  assert.equal(rows.length, 1); assert.match(rows[0].body, /secret one/);
  assert.ok(rows.every((r) => !/secret two/.test(r.body)), "another contact's draft is hidden");
  const blind = await mk('blind@example.com', ['money.view']);
  const none = await outbox(blind);
  assert.deepEqual(none, [], 'without customer view no addresses or bodies come back');
});
