// GHL lane 7: form builder extras (email/phone/hidden questions, contact-field mapping, embed script, honeypot, rate
// limits), survey skip rules, quizzes with result ranges, workspace isolation. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, read, act, must };
}
const JSON_ACCEPT = { accept: 'application/json' };
const submit = (path, body) => createBrowser(app).post(path, { request_key: randomUUID(), ...body }, JSON_ACCEPT);

async function newForm(a, type, title, fields) {
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const f = await a.must('lead-forms', { action: 'create', title, stage_id: stage, form_type: type });
  await a.must('lead-forms', { action: 'update', form_id: f.id, title, stage_id: stage, locale: 'en', thank_you: 'Thanks, we got it.', fields: JSON.stringify(fields) });
  return f;
}

test('form builder: email/phone/hidden questions, validation, contact mapping, fill-empty only, submissions list', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof age', field_type: 'text' });
  const key = (await one("SELECT field_key FROM crm_custom_fields WHERE label='Roof age'")).field_key;
  const f = await newForm(a, 'form', 'Free inspection', [
    { key: 'cell', label: 'Cell phone', type: 'phone', required: true, maps_to: 'contact.phone' },
    { key: 'alt_email', label: 'Other email', type: 'email' },
    { key: 'age', label: 'Roof age', type: 'text', maps_to: `cf:${key}` },
    { key: 'campaign', label: 'Campaign', type: 'hidden', default: 'spring' },
  ]);
  // The public page shows the hidden default, lets the address override it, and serves the same questions as JSON.
  const page = await createBrowser(app).get(`/f/${f.token}`);
  assert.match(page.body, /name="q_campaign" value="spring"/); assert.match(page.body, /type="tel"/);
  const page2 = await createBrowser(app).get(`/f/${f.token}?campaign=mailer`);
  assert.match(page2.body, /name="q_campaign" value="mailer"/);
  const pub = (await createBrowser(app).get(`/f/${f.token}`, JSON_ACCEPT)).json();
  assert.deepEqual(pub.fields.map(x => x.type), ['phone', 'email', 'text', 'hidden']);
  // Validation: a phone that is not a phone, an email that is not an email, a missing required question, a long hidden value.
  assert.equal((await submit(`/f/${f.token}`, { name: 'Bad', email: 'bad@rankhub-fixtures.com', answers: { cell: 'call me' } })).statusCode, 400);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Bad', email: 'bad@rankhub-fixtures.com', answers: { cell: '859-555-0142', alt_email: 'nope' } })).statusCode, 400);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Bad', email: 'bad@rankhub-fixtures.com', answers: {} })).statusCode, 400);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Bad', email: 'bad@rankhub-fixtures.com', answers: { cell: '859-555-0142', campaign: 'x'.repeat(201) } })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n), 0, 'refused submissions create nothing');
  // A good one creates the contact, takes the phone from the mapped question and fills the mapped custom field.
  const r = await submit(`/f/${f.token}`, { name: 'Dana Roof', email: 'dana@rankhub-fixtures.com', answers: { cell: '859-555-0142', alt_email: 'dana2@rankhub-fixtures.com', age: '12 years', campaign: 'spring' } });
  assert.equal(r.statusCode, 200, r.body);
  const c = await one("SELECT * FROM crm_contacts WHERE email='dana@rankhub-fixtures.com'");
  assert.equal(c.phone, '859-555-0142'); assert.equal(c.source, 'form');
  assert.equal((await one('SELECT value_text FROM crm_custom_field_values WHERE record_id=?', [c.id])).value_text, '12 years');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities')).n), 1, 'a plain form still lands a lead');
  // Same email again: the existing contact's phone and custom field are never overwritten by a stranger's submission.
  const r2 = await submit(`/f/${f.token}`, { name: 'Dana Roof', email: 'dana@rankhub-fixtures.com', answers: { cell: '000-000-0000', age: 'changed' } });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal((await one('SELECT phone FROM crm_contacts WHERE id=?', [c.id])).phone, '859-555-0142');
  assert.equal((await one('SELECT value_text FROM crm_custom_field_values WHERE record_id=?', [c.id])).value_text, '12 years');
  const subs = (await a.read('lead-forms', '&tab=submissions')).extra.submissions;
  assert.equal(subs.length, 2);
  // A mapping that names a field that is gone must not fail the visitor.
  await q('DELETE FROM crm_custom_field_values'); await q('DELETE FROM crm_custom_fields');
  assert.equal((await submit(`/f/${f.token}`, { name: 'Eli', email: 'eli@rankhub-fixtures.com', answers: { cell: '859-555-0143', age: '3 years' } })).statusCode, 200);
  // A mapping is checked when the form is saved.
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const bad = await a.act('lead-forms', { action: 'update', form_id: f.id, title: 'x', stage_id: stage, locale: 'en', thank_you: 'x', fields: JSON.stringify([{ key: 'z', label: 'Z', type: 'text', maps_to: 'contact.password' }]) });
  assert.equal(bad.statusCode, 400);
});

test('spam: honeypot stores nothing; per-address rate limit answers 429', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Contact', []);
  const trap = await submit(`/f/${f.token}`, { name: 'Bot', email: 'bot@rankhub-fixtures.com', website: 'http://spam.example' });
  assert.equal(trap.statusCode, 200, 'the bot is told it worked');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_submissions')).n), 0);
  // 20 per address per 15 minutes (the honeypot request above was number 1).
  let last;
  for (let i = 0; i < 20; i++) last = await submit(`/f/${f.token}`, { name: 'Bot', email: `bot${i}@example.com`, website: 'x' });
  assert.equal(last.statusCode, 429); assert.equal(last.headers['retry-after'], '900');
});

test('embed script: served for a real token, bound to it, refused otherwise', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Embed me', []);
  const js = await createBrowser(app).get(`/f/${f.token}/embed.js`);
  assert.equal(js.statusCode, 200); assert.match(js.headers['content-type'], /javascript/);
  assert.ok(js.body.includes(`/f/${f.token}?embed=1`)); assert.equal(js.headers['x-content-type-options'], 'nosniff');
  assert.equal((await createBrowser(app).get('/f/not-a-token/embed.js')).statusCode, 404);
  const list = (await a.read('lead-forms')).extra.forms.find(x => x.id === f.id);
  assert.match(list.embed_script, new RegExp(`/f/${f.token}/embed.js`)); assert.match(list.embed, /\?embed=1/);
});

test('embedded form: a cookie-less cross-site POST from an iframe is captured, the page has no RankHub header; a logged-in POST still needs CSRF', async () => {
  const a = await tenant('owner-embed@example.com');
  const f = await newForm(a, 'form', 'Fleet website leads', [{ key: 'site', label: 'Site', type: 'hidden' }, { key: 'message', label: 'Message', type: 'textarea' }]);
  // The frame: ?embed=1&site=<domain>. No sign-in / create-account chrome, the hidden site question takes the address value, and the
  // form posts back with ?embed=1 so the answer page stays framed and chrome-free too.
  const page = await createBrowser(app).get(`/f/${f.token}?embed=1&site=danville.example`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Create account/); assert.doesNotMatch(page.body, /class="pub-top"/);
  assert.ok(page.body.includes(`action="/f/${f.token}?embed=1"`), 'the form posts back in embed mode');
  assert.match(page.body, /name="q_site" value="danville.example"/);
  const plain = await createBrowser(app).get(`/f/${f.token}`);
  assert.match(plain.body, /class="pub-top"/, 'the stand-alone page keeps its header');
  assert.match(plain.body, new RegExp(`action="/f/${f.token}"`));
  // The browser inside a cross-site iframe sends no SameSite cookie and no CSRF header: a plain url-encoded form post.
  const requestKey = page.body.match(/name="request_key" value="([^"]+)"/)[1];
  const fields = { request_key: requestKey, name: 'Iris Frame', email: 'iris@rankhub-fixtures.com', phone: '859-555-0100', q_site: 'danville.example', q_message: 'Test', website: '', utm_source: '', utm_medium: '', utm_campaign: '', referrer: 'https://danville.example/contact/' };
  const post = () => app.inject({ method: 'POST', url: `/f/${f.token}?embed=1`, payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://danville.example' } });
  const r = await post();
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.body, /Thanks, we got it\./); assert.match(r.body, /rhFormHeight/); assert.doesNotMatch(r.body, /Create account/);
  const c = await one("SELECT * FROM crm_contacts WHERE email='iris@rankhub-fixtures.com'");
  assert.ok(c, 'the contact is created');
  const sub = await one('SELECT answers FROM crm_submissions WHERE contact_id=?', [c.id]);
  const answers = typeof sub.answers === 'string' ? JSON.parse(sub.answers) : sub.answers;
  assert.equal(answers.site, 'danville.example'); assert.equal(answers.message, 'Test');
  // A double click (same request_key) stores one submission.
  assert.equal((await post()).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_submissions')).n), 1);
  // The JSON door without a key is still refused; the exemption is for logged-out visitors only.
  const nokey = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: { name: 'X', email: 'x@rankhub-fixtures.com' }, headers: { origin: 'https://danville.example' } });
  assert.equal(nokey.statusCode, 400, nokey.body);
  const forged = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: { request_key: randomUUID(), name: 'Y', email: 'y@rankhub-fixtures.com' }, headers: { cookie: `rh_session=${session(a.userId, a.workspaceId)}` } });
  assert.equal(forged.statusCode, 403, forged.body);
});

test('survey skip rules: skipped step is neither required nor stored; no rule means required', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'survey', 'Roof check', [
    { key: 'roof', label: 'Roof type', type: 'select', options: ['Shingle', 'Metal'], required: true },
    { key: 'age', label: 'Roof age', type: 'text', required: true, step: 2 },
    { key: 'notes', label: 'Anything else', type: 'text', step: 3 },
  ]);
  // Rule: Metal roofs skip step 2.
  await a.must('lead-forms', { action: 'add-rule', form_id: f.id, from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 3 });
  const form = (await a.read('lead-forms', '&tab=surveys')).extra.forms.find(x => x.id === f.id);
  assert.deepEqual(form.logic, [{ from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 3 }]);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Pat', email: 'pat@rankhub-fixtures.com', answers: { roof: 'Shingle' } })).statusCode, 400, 'step 2 is required when not skipped');
  const metal = await submit(`/f/${f.token}`, { name: 'Pat', email: 'pat@rankhub-fixtures.com', answers: { roof: 'Metal', age: 'sneaky', notes: 'ok' } });
  assert.equal(metal.statusCode, 200, metal.body);
  const stored = (await a.read('lead-forms', '&tab=submissions')).extra.submissions[0].answers;
  assert.deepEqual(stored, { roof: 'Metal', notes: 'ok' }, 'an answer from a skipped step is dropped');
  assert.equal((await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { roof: 'Shingle', age: '8' } })).statusCode, 200);
  // The public page ships the rules for the browser.
  const page = await createBrowser(app).get(`/f/${f.token}`);
  assert.match(page.body, /data-logic="\[\{&#34;from&#34;:1/);
  // Rules only go forward and only to real steps; removing the question drops the rule instead of blocking the edit.
  assert.equal((await a.act('lead-forms', { action: 'add-rule', form_id: f.id, from: 3, key: 'roof', op: 'is', value: 'Metal', goto: 1 })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'add-rule', form_id: f.id, from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 9 })).statusCode, 400);
  await a.must('lead-forms', { action: 'remove-question', form_id: f.id, key: 'notes' });
  assert.deepEqual((await a.read('lead-forms', '&tab=surveys')).extra.forms.find(x => x.id === f.id).logic, []);
  await a.must('lead-forms', { action: 'add-rule', form_id: f.id, from: 1, key: 'roof', op: 'is', value: 'Metal', goto: 'end' });
  await a.must('lead-forms', { action: 'remove-rule', form_id: f.id, index: 0 });
  assert.deepEqual((await a.read('lead-forms', '&tab=surveys')).extra.forms.find(x => x.id === f.id).logic, []);
});

test('quiz: scored answers, result ranges, result shown, stored, survey_submitted raised with the result', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'quiz', 'How ready is your roof?', [
    { key: 'age', label: 'Roof age', type: 'select', options: ['Under 10 years', '10 to 20 years', 'Over 20 years'], points: { 'Under 10 years': 1, '10 to 20 years': 5, 'Over 20 years': 10 }, required: true },
    { key: 'leaks', label: 'Leaks', type: 'select', options: ['No', 'Yes'], points: { No: 0, Yes: 5 }, step: 2 },
  ]);
  const view = (await a.read('lead-forms', '&tab=quizzes')).extra;
  assert.equal(view.forms.length, 1); assert.equal(view.forms[0].form_type, 'quiz'); assert.equal(view.forms[0].create_opportunity, 0);
  assert.equal((await a.read('lead-forms', '&tab=surveys')).extra.forms.length, 0, 'a quiz is not listed as a survey');
  await a.must('lead-forms', { action: 'add-bucket', form_id: f.id, title: 'In good shape', min: 0, max: 5, message: 'Keep up yearly checks.' });
  await a.must('lead-forms', { action: 'add-bucket', form_id: f.id, title: 'Time to plan', min: 6, max: 20, message: 'Book an inspection.' });
  assert.equal((await a.act('lead-forms', { action: 'add-bucket', form_id: f.id, title: 'Overlap', min: 5, max: 7 })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'add-bucket', form_id: f.id, title: 'Backwards', min: 9, max: 8 })).statusCode, 400);
  // A published workflow on survey_submitted receives the quiz result.
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Quiz done' });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'survey_submitted', filters: { form_id: String(f.id) } }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: 'Quiz taker' } }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const hi = await submit(`/f/${f.token}`, { name: 'Old Roof', email: 'old@rankhub-fixtures.com', answers: { age: 'Over 20 years', leaks: 'Yes' } });
  assert.equal(hi.statusCode, 200, hi.body);
  assert.deepEqual(hi.json().result, { score: 15, title: 'Time to plan', message: 'Book an inspection.' });
  const lo = await submit(`/f/${f.token}`, { name: 'New Roof', email: 'new@rankhub-fixtures.com', answers: { age: 'Under 10 years' } });
  assert.equal(lo.json().result.title, 'In good shape'); assert.equal(lo.json().result.score, 1);
  const subs = (await a.read('lead-forms', '&tab=submissions')).extra.submissions;
  assert.deepEqual(subs.map(s => [s.score, s.result_title]).sort((x, y) => x[0] - y[0]), [[1, 'In good shape'], [15, 'Time to plan']]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities')).n), 0);
  const ev = await one("SELECT payload FROM crm_workflow_events WHERE event_type='survey_submitted' ORDER BY id LIMIT 1");
  const payload = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload;
  assert.equal(payload.form_type, 'quiz'); assert.equal(payload.result_title, 'Time to plan'); assert.equal(payload.score, 15);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_workflow_events WHERE event_type='quiz_submitted'")).n), 0, 'no new trigger kind');
  // The browser form post shows the results page, not just the thank-you line.
  const html = await createBrowser(app).request({ method: 'POST', url: `/f/${f.token}`, payload: new URLSearchParams({ name: 'Web Quiz', email: 'webq@rankhub-fixtures.com', request_key: randomUUID(), q_age: '10 to 20 years' }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(html.statusCode, 200); assert.match(html.body, /In good shape/); assert.match(html.body, /Keep up yearly checks\./);
  // A replayed submission key returns the same result without a second row; removing a range keeps the rest.
  const key = randomUUID(); const body = { name: 'Replay', email: 'replay@rankhub-fixtures.com', request_key: key, answers: { age: 'Under 10 years' } };
  const r1 = await createBrowser(app).post(`/f/${f.token}`, body, JSON_ACCEPT); const r2 = await createBrowser(app).post(`/f/${f.token}`, body, JSON_ACCEPT);
  assert.deepEqual(r1.json().result, r2.json().result);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_submissions WHERE request_key=?', [key])).n), 1);
  await a.must('lead-forms', { action: 'remove-bucket', form_id: f.id, index: 0 });
  assert.equal((await a.read('lead-forms', '&tab=quizzes')).extra.forms[0].result_buckets.length, 1);
});

test('workspace isolation: another workspace cannot edit, rule, bucket or list this form, and its submissions stay apart', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const f = await newForm(a, 'quiz', 'A only', [{ key: 'x', label: 'X', type: 'select', options: ['1|2', '2'] }]);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Vis', email: 'vis@rankhub-fixtures.com', answers: {} })).statusCode, 200);
  const bStage = (await b.read('pipelines')).extra.stages[0].id;
  for (const payload of [
    { action: 'add-rule', form_id: f.id, from: 1, key: 'x', op: 'is', value: '1', goto: 'end' },
    { action: 'add-bucket', form_id: f.id, title: 'Hijack', min: 0, max: 1 },
    { action: 'remove-question', form_id: f.id, key: 'x' },
    { action: 'update', form_id: f.id, title: 'Hijacked', stage_id: bStage, locale: 'en', thank_you: 'x', fields: '[]' },
  ]) assert.equal((await b.act('lead-forms', payload)).statusCode, 404, JSON.stringify(payload));
  assert.equal((await b.read('lead-forms', '&tab=quizzes')).extra.forms.length, 0);
  assert.equal((await b.read('lead-forms', '&tab=submissions')).extra.submissions.length, 0);
  assert.equal((await b.read('lead-forms', `&tab=submissions&form=${f.id}`)).extra.submissions.length, 0);
  assert.equal((await one('SELECT title FROM crm_forms WHERE id=?', [f.id])).title, 'A only');
  assert.equal((await a.read('lead-forms', '&tab=submissions')).extra.submissions.length, 1);
});
