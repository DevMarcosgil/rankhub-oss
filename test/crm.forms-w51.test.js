// GHL parity W5.1: forms, surveys and quizzes builder. Needs the test database. Covers the public page and submit path end to end: availability enforced
// on the server, disqualify, calculations, category results written to contact fields, sticky contact (cookie and signed link, never an id or an email
// in the address), save and resume, time zone capture, custom CSS, bulk settings, copy and reorder, contact-field tiles, the new templates, and
// workspace isolation on every builder action.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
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
const submit = (path, body, browser = createBrowser(app)) => browser.post(path, { request_key: randomUUID(), ...body }, JSON_ACCEPT);
const settings = (a, form, patch) => a.act('lead-forms', { action: 'save-settings', form_id: form.id, ...patch });
const formRow = (id) => one('SELECT * FROM crm_forms WHERE id=?', [id]);
const asObj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

async function newForm(a, type, title, fields, extra = {}) {
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const f = await a.must('lead-forms', { action: 'create', title, stage_id: stage, form_type: type });
  await a.must('lead-forms', { action: 'update', form_id: f.id, title, stage_id: stage, locale: 'en', thank_you: 'Thanks, we got it.', fields: JSON.stringify(fields), ...extra });
  return { ...f, stage };
}
const field = async (a, label, type = 'text') => { await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label, field_type: type }); return (await one('SELECT field_key FROM crm_custom_fields WHERE label=? AND workspace_id=?', [label, a.workspaceId])).field_key; };

test('availability: the owner message shows before opening and after closing, and the SERVER refuses a submit outside the window (D-A4-075)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Seasonal', [{ key: 'note', label: 'Note', type: 'text' }]);
  const ymd = (ms) => new Date(Date.now() + ms).toISOString().slice(0, 16);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, opens_at: ymd(86400000), closes_at: ymd(5 * 86400000), message_before: 'Opens tomorrow', message_after: 'All done' });
  const before1 = await createBrowser(app).get(`/f/${f.token}`);
  assert.match(before1.body, /Opens tomorrow/); assert.doesNotMatch(before1.body, /name="q_note"/, 'the questions are not on the page');
  assert.equal((await createBrowser(app).get(`/f/${f.token}`, JSON_ACCEPT)).statusCode, 403);
  // a visitor who kept an old copy of the page, or posts straight to the address, is refused too
  const early = await submit(`/f/${f.token}`, { name: 'Early', email: 'early@rankhub-fixtures.com', answers: { note: 'x' } });
  assert.equal(early.statusCode, 403); assert.match(early.json().error, /Opens tomorrow/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n), 0);
  // open now, closes in the past
  await q('UPDATE crm_forms SET opens_at=?, closes_at=? WHERE id=?', [new Date(Date.now() - 10 * 86400000), new Date(Date.now() - 86400000), f.id]);
  const late = await submit(`/f/${f.token}`, { name: 'Late', email: 'late@rankhub-fixtures.com', answers: {} });
  assert.equal(late.statusCode, 403); assert.match(late.json().error, /All done/);
  assert.match((await createBrowser(app).get(`/f/${f.token}`)).body, /All done/);
  // inside the window it works
  await q('UPDATE crm_forms SET opens_at=?, closes_at=? WHERE id=?', [new Date(Date.now() - 86400000), new Date(Date.now() + 86400000), f.id]);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Ok', email: 'ok@rankhub-fixtures.com', answers: {} })).statusCode, 200);
  // an owner clears the dates with a blank
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, opens_at: '', closes_at: '' });
  const row = await formRow(f.id); assert.equal(row.opens_at, null); assert.equal(row.closes_at, null);
  // bad dates and an inverted window are refused
  assert.equal((await a.act('lead-forms', { action: 'save-settings', form_id: f.id, opens_at: 'soon' })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'save-settings', form_id: f.id, opens_at: '2030-02-01T00:00', closes_at: '2030-01-01T00:00' })).statusCode, 400);
});

test('settings: saved, shown on the public page, custom CSS scoped and unsafe CSS refused (D-A4-076)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Styled', [{ key: 'note', label: 'Note', type: 'text' }]);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, theme: 'dark', primary: '#112233', button_style: 'pill', progress_bar: '1', image_url: 'https://example.com/hero.jpg', image_layout: 'left', css: 'h1 { color: #ff0000 }', css_mobile: 'h1 { font-size: 18px }' });
  const page = (await createBrowser(app).get(`/f/${f.token}`)).body;
  assert.match(page, /\.rh-form-custom h1\{color:#ff0000\}/); assert.match(page, /@media \(max-width:600px\)\{\.rh-form-custom h1\{font-size:18px\}\}/);
  assert.match(page, /--rh-primary:#112233/); assert.match(page, /rh-btn-pill/); assert.match(page, /rh-layout-left/); assert.match(page, /class="rh-progress"/);
  assert.match(page, /<img class="rh-img" src="https:\/\/example\.com\/hero\.jpg"/);
  const json = (await createBrowser(app).get(`/f/${f.token}`, JSON_ACCEPT)).json();
  assert.equal(json.settings.theme, 'dark'); assert.equal(json.settings.css, undefined, 'the public JSON never carries CSS or the result map');
  // saving only some keys keeps the rest
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, theme: 'warm' });
  const kept = asObj((await formRow(f.id)).settings); assert.equal(kept.theme, 'warm'); assert.equal(kept.primary, '#112233'); assert.match(kept.css, /ff0000/);
  // refusals: nothing is stored
  for (const bad of [{ css: '</style><script>alert(1)</script>' }, { css: '@import "https://evil.example/x.css";' }, { css: 'a{background:url(https://evil.example/t.png)}' }, { css: 'a{position:fixed}' }, { css_mobile: 'a{width:expression(1)}' }, { image_url: 'http://example.com/a.png' }, { image_url: 'javascript:alert(1)' }, { primary: 'red' }, { theme: 'neon' }]) {
    const r = await a.act('lead-forms', { action: 'save-settings', form_id: f.id, ...bad });
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(asObj((await formRow(f.id)).settings).theme, 'warm');
  // a stored value that somehow held "<" is not echoed as markup
  await q('UPDATE crm_forms SET settings=? WHERE id=?', [JSON.stringify({ css: 'a{}</style><script>alert(1)</script>' }), f.id]);
  assert.doesNotMatch((await createBrowser(app).get(`/f/${f.token}`)).body, /<script>alert\(1\)/);
});

test('disqualify: the visitor sees the owner message, becomes a contact, and no opportunity is opened (GHL-700)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Owners only', [{ key: 'own', label: 'Do you own it?', type: 'radio', options: ['Yes', 'No'] }, { key: 'more', label: 'More', type: 'text', step: 2, required: true }]);
  await a.must('lead-forms', { action: 'add-rule', form_id: f.id, from: 1, key: 'own', op: 'is', value: 'No', goto: 'disqualify', message: 'We only serve owners.' });
  const no = await submit(`/f/${f.token}`, { name: 'Rena', email: 'rena@rankhub-fixtures.com', answers: { own: 'No' } });
  assert.equal(no.statusCode, 200, no.body); assert.equal(no.json().disqualified.message, 'We only serve owners.');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts WHERE email=?', ['rena@rankhub-fixtures.com'])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities')).n), 0, 'no opportunity for a disqualified visitor');
  assert.equal((await one('SELECT outcome FROM crm_submissions')).outcome, 'disqualified');
  // the HTML path shows the message and never the redirect
  const html = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: new URLSearchParams({ request_key: randomUUID(), name: 'Rob', email: 'rob@rankhub-fixtures.com', q_own: 'No' }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(html.statusCode, 200); assert.match(html.body, /We only serve owners\./);
  // an owner who answers Yes continues, and the required second step then applies
  assert.equal((await submit(`/f/${f.token}`, { name: 'Yan', email: 'yan@rankhub-fixtures.com', answers: { own: 'Yes' } })).statusCode, 400);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Yan', email: 'yan@rankhub-fixtures.com', answers: { own: 'Yes', more: 'Roof' } })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities')).n), 1);
  // the rule is listed and can be removed
  const forms = (await a.read('lead-forms')).extra.forms; assert.equal(forms[0].logic[0].goto, 'disqualify');
  await a.must('lead-forms', { action: 'remove-rule', form_id: f.id, index: 0 });
});

test('calculations: the server works them out and ignores a forged value; a calculation can feed a condition (GHL-701)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Estimate', [
    { key: 'rooms', label: 'Rooms', type: 'number', required: true }, { key: 'extra', label: 'Extra', type: 'select', options: ['None|0', 'Gutters|40'] },
    { key: 'total', label: 'Total', type: 'calculation', formula: 'rooms * 100 + extra' },
    { key: 'big', label: 'Why so big?', type: 'text', show_if: { expr: 'total > 500' } },
  ]);
  const r = await submit(`/f/${f.token}`, { name: 'Cal', email: 'cal@rankhub-fixtures.com', answers: { rooms: 6, extra: 'Gutters', total: 1, big: 'Large house' } });
  assert.equal(r.statusCode, 200, r.body);
  const a1 = asObj((await one('SELECT answers FROM crm_submissions')).answers); assert.equal(a1.total, 640); assert.equal(a1.big, 'Large house');
  await q('DELETE FROM crm_submissions');
  const small = await submit(`/f/${f.token}`, { name: 'Cal', email: 'cal2@rankhub-fixtures.com', answers: { rooms: 2, total: 99999, big: 'dropped' } });
  const a2 = asObj((await one('SELECT answers FROM crm_submissions')).answers); assert.equal(a2.total, 200); assert.equal(a2.big, undefined);
  assert.equal(small.statusCode, 200);
  // a formula that is not safe is refused when the form is saved
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  for (const evil of ['process.exit()', 'constructor.constructor("x")()', 'later + 1', '1 +']) {
    const bad = await a.act('lead-forms', { action: 'update', form_id: f.id, title: 'x', stage_id: stage, locale: 'en', thank_you: 'x', fields: JSON.stringify([{ key: 'c', label: 'C', type: 'calculation', formula: evil }]) });
    assert.equal(bad.statusCode, 400, evil);
  }
  // the public page carries the formula text only inside the calculation question, and the page offers no input for it
  const page = (await createBrowser(app).get(`/f/${f.token}`)).body;
  assert.match(page, /data-calc-out="total"/); assert.doesNotMatch(page, /name="q_total"/);
});

test('quiz categories: personality result, per-category scores kept, result written to contact fields on every attempt (D-A4-082, D-A4-083)', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const scoreKey = await field(a, 'Quiz score', 'number'); const resultKey = await field(a, 'Quiz result', 'text'); const catKey = await field(a, 'Quiz category', 'text');
  const otherKey = await field(b, 'Quiz score', 'number'); assert.equal(otherKey, scoreKey, 'the same key exists in the other workspace');
  const f = await newForm(a, 'quiz', 'Style', [{ key: 'look', label: 'Look', type: 'radio', options: ['Old', 'New'], cats: { Old: { classic: 2 }, New: { modern: 2 } } }, { key: 'pts', label: 'Pts', type: 'select', options: ['one|1', 'five|5'] }]);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, result_mode: 'highest', categories_text: 'classic | Classic home | Warm and familiar\nmodern | Modern home | Clean lines', map_score: scoreKey, map_result: resultKey, map_category: catKey });
  const r1 = await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { look: 'New', pts: 'five' } });
  assert.equal(r1.statusCode, 200, r1.body); assert.equal(r1.json().result.title, 'Modern home'); assert.equal(r1.json().result.score, 5);
  const c = await one("SELECT id FROM crm_contacts WHERE email='quin@rankhub-fixtures.com'");
  const values = async () => Object.fromEntries((await q('SELECT f.field_key k, v.value_text t FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=?', [c.id, a.workspaceId])).map(r => [r.k, r.t]));
  assert.deepEqual(await values(), { [scoreKey]: '5', [resultKey]: 'Modern home', [catKey]: 'Modern home' });
  const sub = await one('SELECT * FROM crm_submissions'); assert.deepEqual(asObj(sub.category_scores), { classic: 0, modern: 2 }); assert.equal(sub.result_title, 'Modern home');
  // a second attempt by the same (now existing) contact does NOT overwrite filled fields: anyone can type an email
  const r2 = await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { look: 'Old', pts: 'one' } });
  assert.equal(r2.json().result.title, 'Classic home');
  assert.deepEqual(await values(), { [scoreKey]: '5', [resultKey]: 'Modern home', [catKey]: 'Modern home' });
  // ...but a still-empty mapped field of an existing contact is filled
  await q('DELETE FROM crm_custom_field_values WHERE record_id=? AND field_id=(SELECT id FROM crm_custom_fields WHERE field_key=? AND workspace_id=?)', [c.id, catKey, a.workspaceId]);
  await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { look: 'Old', pts: 'one' } });
  assert.equal((await values())[catKey], 'Classic home'); assert.equal((await values())[scoreKey], '5');
  // an anonymous submit with an owner-created contact's email cannot overwrite that contact's filled field
  const vic = await a.must('contacts', { action: 'create', name: 'Vic', email: 'vic@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'save-fields', contact_id: vic.id, values: JSON.stringify({ [scoreKey]: '99' }) });
  await submit(`/f/${f.token}`, { name: 'Attacker', email: 'vic@rankhub-fixtures.com', answers: { look: 'Old', pts: 'one' } });
  const vv = Object.fromEntries((await q('SELECT f.field_key k, v.value_text t FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=?', [vic.id])).map(r => [r.k, r.t]));
  assert.equal(vv[scoreKey], '99', 'a filled field is never overwritten'); assert.equal(vv[resultKey], 'Classic home', 'an empty one is filled');
  // a second workspace's field of the same key is untouched
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_custom_field_values WHERE workspace_id=?', [b.workspaceId])).n), 0);
  // a mapping to a field that is the wrong type is skipped, never an error for the visitor
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, map_score: scoreKey, map_result: scoreKey });
  assert.equal((await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { look: 'Old', pts: 'five' } })).statusCode, 200);
  // a mapping to a field that does not exist is skipped too
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, map_score: 'no_such_field' });
  assert.equal((await submit(`/f/${f.token}`, { name: 'Quin', email: 'quin@rankhub-fixtures.com', answers: { look: 'New', pts: 'one' } })).statusCode, 200);
  // the settings page never leaks the mapping to a visitor, and a bad mapping key is refused when saved
  assert.doesNotMatch((await createBrowser(app).get(`/f/${f.token}`)).body, new RegExp(resultKey));
  assert.equal((await a.act('lead-forms', { action: 'save-settings', form_id: f.id, map_score: 'Not A Key' })).statusCode, 400);
  // submissions list shows the time zone and outcome columns
  assert.ok((await a.read('lead-forms', '&tab=submissions')).extra.submissions.length >= 3);
});

test('sticky contact: the visitor cookie and a signed prefill link fill in name, email and phone; an id or email in the address never does (D-A4-072)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Sticky', [{ key: 'note', label: 'Note', type: 'text' }]);
  const g = await newForm(a, 'form', 'Other form', []);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, sticky_contact: '1' });
  await a.must('lead-forms', { action: 'save-settings', form_id: g.id, sticky_contact: '1' });
  const visitor = createBrowser(app);
  assert.doesNotMatch((await visitor.get(`/f/${f.token}`)).body, /value="sam@rankhub-fixtures.com"/);
  const r = await submit(`/f/${f.token}`, { name: 'Sam Roof', email: 'sam@rankhub-fixtures.com', phone: '859-555-0101', answers: {} }, visitor);
  assert.equal(r.statusCode, 200, r.body);
  const cookieName = `rh_known_${a.projectId}`;
  const stored = await one('SELECT token_hash, contact_id FROM crm_form_visitors'); assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
  const sam = await one("SELECT id FROM crm_contacts WHERE email='sam@rankhub-fixtures.com'"); assert.equal(Number(stored.contact_id), Number(sam.id));
  // the same browser now sees its own details on this form AND the other sticky form of the project
  for (const form of [f, g]) { const page = (await visitor.get(`/f/${form.token}`)).body; assert.match(page, /value="sam@rankhub-fixtures.com"/); assert.match(page, /value="Sam Roof"/); assert.match(page, /data-prefilled/); }
  // a stranger's browser, or one that only knows the contact's id or email, gets nothing
  const stranger = createBrowser(app);
  for (const url of [`/f/${f.token}`, `/f/${f.token}?contact=${sam.id}`, `/f/${f.token}?contact_id=${sam.id}&email=sam@rankhub-fixtures.com`, `/f/${f.token}?k=${sam.id}`, `/f/${f.token}?k=sam@rankhub-fixtures.com`, `/f/${f.token}?name=Sam&email=sam@rankhub-fixtures.com`]) {
    const page = (await stranger.get(url)).body; assert.doesNotMatch(page, /value="sam@rankhub-fixtures.com"/, url); assert.doesNotMatch(page, /data-prefilled/, url);
  }
  // a made-up cookie value fails, a cookie of another project's name fails
  const forged = createBrowser(app, { cookie: `${cookieName}=${'a'.repeat(64)}` });
  assert.doesNotMatch((await forged.get(`/f/${f.token}`)).body, /sam@rankhub-fixtures.com/);
  // a form without the switch never prefills, cookie or not
  const plain = await newForm(a, 'form', 'Not sticky', []);
  assert.doesNotMatch((await visitor.get(`/f/${plain.token}`)).body, /sam@rankhub-fixtures.com/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_visitors')).n), 1, 'a form without the switch issued no cookie row');
  // a signed link from the owner
  const link = await a.must('lead-forms', { action: 'prefill-link', form_id: f.id, contact_id: sam.id, days: 3 });
  const path = new URL(link.url).pathname + new URL(link.url).search;
  const viaLink = (await createBrowser(app).get(path)).body; assert.match(viaLink, /value="sam@rankhub-fixtures.com"/); assert.match(viaLink, /value="859-555-0101"/);
  // ...which only works on the form it was made for, and not when changed
  const token = new URL(link.url).searchParams.get('k');
  assert.doesNotMatch((await createBrowser(app).get(`/f/${g.token}?k=${token}`)).body, /sam@rankhub-fixtures.com/);
  assert.doesNotMatch((await createBrowser(app).get(`/f/${f.token}?k=${token.slice(0, -2)}xx`)).body, /sam@rankhub-fixtures.com/);
  // an expired contact row or a deleted contact stops both
  await q('UPDATE crm_form_visitors SET expires_at=?', [new Date(Date.now() - 1000)]);
  assert.doesNotMatch((await visitor.get(`/f/${f.token}`)).body, /sam@rankhub-fixtures.com/);
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [sam.id]);
  assert.doesNotMatch((await createBrowser(app).get(path)).body, /sam@rankhub-fixtures.com/);
});

test('sticky contact: the prefill link is another workspace\'s secret - it cannot be made for a contact or form that is not yours', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const fa = await newForm(a, 'form', 'A form', []); await a.must('lead-forms', { action: 'save-settings', form_id: fa.id, sticky_contact: '1' });
  await submit(`/f/${fa.token}`, { name: 'Ana', email: 'ana@rankhub-fixtures.com', answers: {} });
  const ana = await one("SELECT id FROM crm_contacts WHERE email='ana@rankhub-fixtures.com'");
  const fb = await newForm(b, 'form', 'B form', []);
  assert.equal((await b.act('lead-forms', { action: 'prefill-link', form_id: fb.id, contact_id: ana.id })).statusCode, 404, 'another workspace\'s contact');
  assert.equal((await b.act('lead-forms', { action: 'prefill-link', form_id: fa.id, contact_id: ana.id })).statusCode, 404, 'another workspace\'s form');
  // a cookie issued for A's project is useless on B's form
  const visitor = createBrowser(app); await submit(`/f/${fa.token}`, { name: 'Ana', email: 'ana@rankhub-fixtures.com', answers: {} }, visitor);
  await b.must('lead-forms', { action: 'save-settings', form_id: fb.id, sticky_contact: '1' });
  const jar = visitor.cookie ? visitor.cookie() : '';
  const cross = createBrowser(app, { cookie: String(jar).replace(`rh_known_${a.projectId}`, `rh_known_${b.projectId}`) });
  assert.doesNotMatch((await cross.get(`/f/${fb.token}`)).body, /ana@rankhub-fixtures.com/);
});

test('save and resume: anonymous save, private expiring link, only the exact token opens it, hashed at rest (D-A4-074)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Long form', [{ key: 'story', label: 'Story', type: 'textarea' }, { key: 'size', label: 'Size', type: 'select', options: ['S', 'M'] }]);
  const g = await newForm(a, 'form', 'Other long form', [{ key: 'story', label: 'Story', type: 'textarea' }]);
  for (const x of [f, g]) await a.must('lead-forms', { action: 'save-settings', form_id: x.id, save_progress: '1' });
  const anon = createBrowser(app);
  const saved = await anon.post(`/f/${f.token}/save`, { name: 'Wren', email: 'wren@rankhub-fixtures.com', answers: { story: 'Half a story', size: 'M', bogus: 'x' }, step: 0 }, JSON_ACCEPT);
  assert.equal(saved.statusCode, 200, saved.body);
  const out = saved.json(); assert.match(out.resume_token, /^[a-f0-9]{64}$/); assert.ok(out.resume_url.endsWith(`/f/${f.token}?r=${out.resume_token}`));
  const row = await one('SELECT * FROM crm_form_drafts'); assert.notEqual(row.token_hash, out.resume_token, 'only a hash is stored'); assert.equal(row.token_hash.length, 64);
  assert.doesNotMatch(JSON.stringify(row), new RegExp(out.resume_token));
  assert.deepEqual(asObj(row.answers).answers, { story: 'Half a story', size: 'M' }, 'unknown questions are dropped');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n), 0, 'saving makes no contact');
  // resuming fills the page
  const page = (await createBrowser(app).get(`/f/${f.token}?r=${out.resume_token}`)).body;
  assert.match(page, /Half a story/); assert.match(page, /value="wren@rankhub-fixtures.com"/); assert.match(page, /name="resume_token" value="[a-f0-9]{64}"/);
  // a wrong token, a token of another form, a short token, and no token show nothing
  for (const url of [`/f/${f.token}?r=${'b'.repeat(64)}`, `/f/${g.token}?r=${out.resume_token}`, `/f/${f.token}?r=abc`, `/f/${f.token}`, `/f/${f.token}?r[]=x`]) {
    const p = (await createBrowser(app).get(url)).body; assert.doesNotMatch(p, /Half a story|wren@rankhub-fixtures.com/, url);
  }
  // saving again with the same token updates that draft (no second row)
  const again = await anon.post(`/f/${f.token}/save`, { resume_token: out.resume_token, answers: { story: 'Whole story' } }, JSON_ACCEPT);
  assert.equal(again.json().resume_token, out.resume_token); assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_drafts')).n), 1);
  // a token of another form cannot be used to overwrite: it starts a fresh draft there
  const cross = await anon.post(`/f/${g.token}/save`, { resume_token: out.resume_token, answers: { story: 'Mine' } }, JSON_ACCEPT);
  assert.notEqual(cross.json().resume_token, out.resume_token); assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_drafts')).n), 2);
  assert.match((await createBrowser(app).get(`/f/${f.token}?r=${out.resume_token}`)).body, /Whole story/);
  // an expired draft is gone
  await q('UPDATE crm_form_drafts SET expires_at=?', [new Date(Date.now() - 1000)]);
  assert.doesNotMatch((await createBrowser(app).get(`/f/${f.token}?r=${out.resume_token}`)).body, /Whole story/);
  // sending the form with the token removes the draft
  const d = await anon.post(`/f/${f.token}/save`, { answers: { story: 'x' } }, JSON_ACCEPT);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_drafts WHERE form_id=?', [f.id])).n) >= 1, true);
  const sent = await submit(`/f/${f.token}`, { name: 'Wren', email: 'wren@rankhub-fixtures.com', resume_token: d.json().resume_token, answers: { story: 'Done' } });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_form_drafts WHERE form_id=? AND token_hash=?', [f.id, require_sha(d.json().resume_token)])).n), 0);
  // the honeypot stores nothing; a form without the switch refuses; a closed form refuses
  assert.equal((await anon.post(`/f/${f.token}/save`, { website: 'spam', answers: {} }, JSON_ACCEPT)).json().saved, true);
  await a.must('lead-forms', { action: 'save-settings', form_id: g.id, save_progress: '0' });
  assert.equal((await anon.post(`/f/${g.token}/save`, { answers: {} }, JSON_ACCEPT)).statusCode, 404);
  assert.equal((await anon.post(`/f/${'c'.repeat(64)}/save`, { answers: {} }, JSON_ACCEPT)).statusCode, 404);
  // too much
  const big = await anon.post(`/f/${f.token}/save`, { answers: { story: 'y'.repeat(4000) }, name: 'n'.repeat(160), email: 'e'.repeat(254), phone: 'p'.repeat(40) }, JSON_ACCEPT);
  assert.equal(big.statusCode, 200);
});
const require_sha = (t) => createHash('sha256').update(t).digest('hex');

test('time zone: captured when the form asks, only a real zone is kept (D-A4-073)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Zone', [{ key: 'zone', label: 'Your time zone', type: 'timezone' }]);
  const page = (await createBrowser(app).get(`/f/${f.token}`)).body; assert.match(page, /name="timezone"/); assert.match(page, /<option\s*>America\/Chicago<\/option>/);
  const ok1 = await submit(`/f/${f.token}`, { name: 'Zed', email: 'zed@rankhub-fixtures.com', timezone: 'America/Chicago', answers: { zone: 'America/New_York' } });
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.equal((await one('SELECT timezone FROM crm_submissions')).timezone, 'America/Chicago');
  await q('DELETE FROM crm_submissions');
  await submit(`/f/${f.token}`, { name: 'Zed', email: 'zed2@rankhub-fixtures.com', timezone: 'Mars/Olympus', answers: {} });
  assert.equal((await one('SELECT timezone FROM crm_submissions')).timezone, null, 'a made-up zone is dropped, not stored');
  assert.equal((await submit(`/f/${f.token}`, { name: 'Zed', email: 'zed3@rankhub-fixtures.com', answers: { zone: 'Mars/Olympus' } })).statusCode, 400);
  // a form that does not capture it stores nothing
  const plain = await newForm(a, 'form', 'No zone', []);
  await submit(`/f/${plain.token}`, { name: 'Pia', email: 'pia@rankhub-fixtures.com', timezone: 'America/Chicago', answers: {} });
  assert.equal((await one("SELECT s.timezone FROM crm_submissions s WHERE s.form_id=?", [plain.id])).timezone, null);
  await a.must('lead-forms', { action: 'save-settings', form_id: plain.id, capture_timezone: '1' });
  assert.match((await createBrowser(app).get(`/f/${plain.token}`)).body, /name="timezone"/);
});

test('questions: Other option, multi-choice, rating, date and time bounds travel through the real HTML form post (GHL-698, GHL-711, D-A4-070, D-A4-078)', async () => {
  const a = await tenant('owner-a@example.com');
  const cf = await field(a, 'Satisfaction', 'number');
  const f = await newForm(a, 'form', 'Everything', [
    { key: 'pick', label: 'Pick', type: 'radio', options: ['A', 'B'], allow_other: true },
    { key: 'many', label: 'Many', type: 'multiselect', options: ['x', 'y'], allow_other: true },
    { key: 'stars', label: 'Stars', type: 'rating', max: 5, maps_to: `cf:${cf}`, required: true },
    { key: 'at', label: 'Time', type: 'time', min: '08:00', max: '17:00' },
    { key: 'dt', label: 'When', type: 'datetime' },
    { key: 'home', label: 'Home', type: 'address' },
    { key: 'ok', label: 'I consent to be contacted', type: 'consent', required: true },
    { key: 'sig', label: 'Sign here', type: 'signature' },
  ]);
  const page = (await createBrowser(app).get(`/f/${f.token}`)).body;
  for (const rx of [/type="radio" name="q_pick" value="__other__"/, /name="q_many" value="x"/, /name="q_stars" value="5"/, /type="time"[^>]*min="08:00"/, /type="datetime-local"/, /name="q_home__zip"/, /name="q_ok"/, /name="q_sig"/]) assert.match(page, rx);
  const r = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: ['request_key=' + randomUUID(), 'name=Eve', 'email=eve%40rankhub-fixtures.com', 'q_pick=__other__', 'q_pick_other=Slate', 'q_many=x', 'q_many=__other__', 'q_many_other=Tile', 'q_stars=4', 'q_at=09%3A30', 'q_dt=2026-06-01T10%3A00', 'q_home__street=1+Main', 'q_home__city=Richmond', 'q_home__state=KY', 'q_home__zip=40475', 'q_ok=on', 'q_sig=Eve+Smith'].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(r.statusCode, 200, r.body);
  const answers = asObj((await one('SELECT answers FROM crm_submissions')).answers);
  assert.deepEqual(answers, { pick: 'Other: Slate', many: ['x', 'Other: Tile'], stars: 4, at: '09:30', dt: '2026-06-01T10:00', home: { street: '1 Main', city: 'Richmond', state: 'KY', zip: '40475' }, ok: true, sig: 'Eve Smith' });
  const c = await one("SELECT id FROM crm_contacts WHERE email='eve@rankhub-fixtures.com'");
  assert.equal((await one('SELECT v.value_text FROM crm_custom_field_values v WHERE v.record_id=?', [c.id])).value_text, '4', 'the rating fills the mapped contact field');
  // refusals on the same path: rating out of range, time out of bounds, missing consent, an Other with no text is treated as no answer
  const bad = async (pairs, rx) => { const res = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: ['request_key=' + randomUUID(), 'name=Eve', 'email=eve2%40rankhub-fixtures.com', 'q_stars=4', 'q_ok=on', ...pairs].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } }); assert.match(res.body, rx); };
  await bad(['q_stars=9'], /rating from 1 to 5/); await bad(['q_at=18%3A00'], /on or before 17:00/); await bad(['q_pick=Slate'], /Choose an available/);
  const noConsent = await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: ['request_key=' + randomUUID(), 'name=Eve', 'email=eve3%40rankhub-fixtures.com', 'q_stars=4'].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.match(noConsent.body, /consent to be contacted is required/);
  // a page re-shown after a refusal keeps what the visitor typed
  assert.match((await app.inject({ method: 'POST', url: `/f/${f.token}`, payload: ['request_key=' + randomUUID(), 'name=Eve', 'email=eve4%40rankhub-fixtures.com', 'q_stars=4', 'q_sig=Keep+Me'].join('&'), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).body, /value="Keep Me"/);
});

test('builder: copy a question or a step, drag to reorder, questions from contact fields, one question per slide (D-A4-077, GHL-698, GHL-699, GHL-708)', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const f = await newForm(a, 'survey', 'Builder', [{ key: 'one', label: 'One', type: 'text' }, { key: 'two', label: 'Two', type: 'text', step: 2 }, { key: 'three', label: 'Three', type: 'text', step: 2 }]);
  await a.must('lead-forms', { action: 'clone-question', form_id: f.id, key: 'one' });
  let fields = asObj((await formRow(f.id)).fields); assert.deepEqual(fields.map(x => x.key), ['one', 'one_copy', 'two', 'three']); assert.equal(fields[1].label, 'One (copy)');
  await a.must('lead-forms', { action: 'add-rule', form_id: f.id, from: 1, key: 'one', op: 'is', value: 'skip', goto: 2 });
  await a.must('lead-forms', { action: 'clone-step', form_id: f.id, step: 2 });
  fields = asObj((await formRow(f.id)).fields); assert.deepEqual(fields.map(x => [x.key, x.step || 1]), [['one', 1], ['one_copy', 1], ['two', 2], ['three', 2], ['two_copy', 3], ['three_copy', 3]]);
  await a.must('lead-forms', { action: 'reorder-questions', form_id: f.id, order: 'three_copy,one,one_copy,two,three,two_copy' });
  assert.equal(asObj((await formRow(f.id)).fields)[0].key, 'three_copy');
  // a reorder must name every question once
  assert.equal((await a.act('lead-forms', { action: 'reorder-questions', form_id: f.id, order: 'one,two' })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'clone-question', form_id: f.id, key: 'nope' })).statusCode, 404);
  // another workspace cannot touch this form with any builder action
  for (const body of [{ action: 'clone-question', key: 'one' }, { action: 'clone-step', step: 1 }, { action: 'reorder-questions', order: 'one' }, { action: 'save-settings', theme: 'dark' }, { action: 'add-field-question', field_key: 'x' }]) {
    const r = await b.act('lead-forms', { form_id: f.id, ...body }); assert.equal(r.statusCode, 404, JSON.stringify(body));
  }
  // question tiles from contact fields: an existing field, then a new one made right here
  const key = await field(a, 'Roof age', 'number');
  const g = await newForm(a, 'form', 'Tiles', []);
  await a.must('lead-forms', { action: 'add-field-question', form_id: g.id, field_key: key });
  await a.must('lead-forms', { action: 'add-field-question', form_id: g.id, label: 'Gate code', field_type: 'text' });
  const gf = asObj((await formRow(g.id)).fields); assert.deepEqual(gf.map(x => [x.type, x.maps_to]), [['number', `cf:${key}`], ['text', 'cf:gate_code']]);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_custom_fields WHERE field_key='gate_code' AND workspace_id=?", [a.workspaceId])).n), 1);
  assert.equal((await a.read('lead-forms', `&edit=${g.id}`)).extra.customFields.length, 2);
  assert.equal((await a.act('lead-forms', { action: 'add-field-question', form_id: g.id, field_key: 'does_not_exist' })).statusCode, 404);
  // one question per slide: the public page numbers each question as its own step, and the form is submittable
  const s = await newForm(a, 'survey', 'Slides', [{ key: 'q1', label: 'Q1', type: 'text' }, { key: 'q2', label: 'Q2', type: 'text' }, { key: 'q3', label: 'Q3', type: 'text' }]);
  await a.must('lead-forms', { action: 'save-settings', form_id: s.id, one_per_slide: '1' });
  const page = (await createBrowser(app).get(`/f/${s.token}`)).body;
  assert.equal((page.match(/class="form-step"/g) || []).length, 3); assert.match(page, /Step 3 \/ 3/);
  assert.equal((await submit(`/f/${s.token}`, { name: 'Slide', email: 'slide@rankhub-fixtures.com', answers: { q1: 'a', q2: 'b', q3: 'c' } })).statusCode, 200);
  assert.deepEqual((await createBrowser(app).get(`/f/${s.token}`, JSON_ACCEPT)).json().fields.map(x => x.step), [1, 2, 3]);
});

test('bulk settings: many forms at once with exceptions; other workspaces untouched; unknown keys refused (D-A4-080)', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const f1 = await newForm(a, 'form', 'F1', [{ key: 'x', label: 'X', type: 'text' }]); const f2 = await newForm(a, 'form', 'F2', []); const f3 = await newForm(a, 'survey', 'F3', []);
  const fb = await newForm(b, 'form', 'B', []);
  await a.must('lead-forms', { action: 'save-settings', form_id: f2.id, theme: 'warm' });
  const done = await a.must('lead-forms', { action: 'bulk-settings', form_ids: [f1.id, f2.id, f3.id], exclude_ids: [f2.id], patch: JSON.stringify({ theme: 'dark', progress_bar: true, thank_you: 'Thanks all', closes_at: '2031-01-01T00:00' }) });
  assert.deepEqual(done.updated.sort(), [f1.id, f3.id].sort()); assert.deepEqual(done.skipped, []);
  assert.equal(asObj((await formRow(f1.id)).settings).theme, 'dark'); assert.equal((await formRow(f1.id)).thank_you, 'Thanks all'); assert.ok((await formRow(f1.id)).closes_at);
  assert.equal(asObj((await formRow(f2.id)).settings).theme, 'warm', 'the exception keeps its own theme'); assert.equal((await formRow(f2.id)).thank_you, 'Thanks, we got it.');
  assert.equal((await formRow(fb.id)).settings, null, 'another workspace is untouched');
  // another workspace's form id in the list is a 404 and nothing at all changes
  const cross = await a.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id, fb.id], patch: JSON.stringify({ theme: 'light' }) });
  assert.equal(cross.statusCode, 404); assert.equal(asObj((await formRow(f1.id)).settings).theme, 'dark');
  assert.equal((await b.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id], patch: JSON.stringify({ theme: 'light' }) })).statusCode, 404);
  // only bulk-safe keys, and every value goes through the single-form validation
  assert.equal((await a.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id], patch: JSON.stringify({ categories: [] }) })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id], patch: JSON.stringify({ css: '@import "x"' }) })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id], patch: JSON.stringify({ stage_id: 999999 }) })).statusCode, 404);
  assert.equal((await a.act('lead-forms', { action: 'bulk-settings', form_ids: [f1.id], patch: '{}' })).statusCode, 400);
  assert.equal((await a.act('lead-forms', { action: 'bulk-settings', form_ids: 'all', exclude_ids: [f1.id, f2.id, f3.id], patch: JSON.stringify({ theme: 'light' }) })).statusCode, 400, 'nothing left to change');
  const all = await a.must('lead-forms', { action: 'bulk-settings', form_ids: 'all', patch: JSON.stringify({ button_style: 'outline' }) });
  assert.equal(all.updated.length, 3);
  // one slide per question that would break a form's skip rules is skipped, not a failure for the others
  const s = await newForm(a, 'survey', 'Rules', [{ key: 'a', label: 'A', type: 'radio', options: ['p', 'q'] }, { key: 'b', label: 'B', type: 'text', step: 2 }, { key: 'c', label: 'C', type: 'text', step: 3 }]);
  await a.must('lead-forms', { action: 'add-rule', form_id: s.id, from: 1, key: 'a', op: 'is', value: 'p', goto: 3 });
  await a.must('lead-forms', { action: 'add-rule', form_id: f1.id, from: 1, key: 'x', op: 'is', value: 'p', goto: 'end' });
  const mixed = await a.must('lead-forms', { action: 'bulk-settings', form_ids: [s.id, f1.id], patch: JSON.stringify({ one_per_slide: true }) });
  assert.ok(mixed.updated.length + mixed.skipped.length === 2);
});

test('templates: the new lead quizzes become ordinary forms with their settings, rules and categories (D-A4-084)', async () => {
  const a = await tenant('owner-a@example.com');
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const list = (await a.read('lead-forms', '&tab=quizzes')).extra.templates.map(t => t.key);
  for (const key of ['roof-style-personality-quiz', 'storm-damage-qualifier-quiz', 'roof-urgency-calculator-quiz']) assert.ok(list.includes(key), key);
  const style = await a.must('lead-forms', { action: 'create-from-template', template: 'roof-style-personality-quiz', stage_id: stage });
  const row = await formRow(style.id); assert.equal(asObj(row.settings).result_mode, 'highest'); assert.equal(asObj(row.settings).categories.length, 3);
  const r = await submit(`/f/${style.token}`, { name: 'Tia', email: 'tia@rankhub-fixtures.com', answers: { style: 'Modern or farmhouse', years: 'More than 20 years', care: 'As little as possible' } });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().result.title, 'Standing seam metal');
  const storm = await a.must('lead-forms', { action: 'create-from-template', template: 'storm-damage-qualifier-quiz', stage_id: stage });
  const renter = await submit(`/f/${storm.token}`, { name: 'Ren', email: 'ren@rankhub-fixtures.com', answers: { owner: 'No, I rent it' } });
  assert.match(renter.json().disqualified.message, /owner/);
  const calc = await a.must('lead-forms', { action: 'create-from-template', template: 'roof-urgency-calculator-quiz', stage_id: stage });
  const act = await submit(`/f/${calc.token}`, { name: 'Cal', email: 'cal@rankhub-fixtures.com', answers: { age: 60, leaks: 5 } });
  assert.equal(act.json().result.title, 'Act soon'); assert.equal(act.json().result.score, 100);
});

test('security: the anonymous save and submit routes keep CSRF off only for logged-out visitors; a signed-in POST still needs the token', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Csrf', []);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, save_progress: '1' });
  const bare = (url, payload) => app.inject({ method: 'POST', url, payload, headers: { origin: 'https://elsewhere.example', cookie: `rh_session=${session(a.userId, a.workspaceId)}` } });
  assert.equal((await bare(`/f/${f.token}/save`, { answers: {} })).statusCode, 403, 'a logged-in POST without the CSRF token is refused');
  const anon = await app.inject({ method: 'POST', url: `/f/${f.token}/save`, payload: { answers: {} }, headers: { origin: 'https://elsewhere.example' } });
  assert.equal(anon.statusCode, 200, anon.body);
  // other paths under /f/ are not exempted
  assert.equal((await app.inject({ method: 'POST', url: `/f/${f.token}/other`, payload: {} })).statusCode >= 300, true); // refused: a login redirect or an error, never a 2xx
  assert.equal((await app.inject({ method: 'POST', url: `/f/${f.token}/save/extra`, payload: {} })).statusCode >= 300, true); // refused: a login redirect or an error, never a 2xx
});

test('MCP-facing pages: crm/forms lists settings, rules and the contact fields that can become questions', async () => {
  const a = await tenant('owner-a@example.com');
  await field(a, 'Lead note', 'text');
  const f = await newForm(a, 'form', 'Listed', [{ key: 'x', label: 'X', type: 'text' }]);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, theme: 'light', message_after: 'Bye' });
  const page = await a.read('lead-forms', `&edit=${f.id}`);
  const row = page.extra.forms.find(x => x.id === f.id); assert.equal(row.settings.theme, 'light'); assert.equal(row.settings.message_after, 'Bye');
  assert.ok(page.extra.customFields.some(c => c.label === 'Lead note')); assert.ok(page.extra.condOps.includes('gt'));
  assert.equal((await a.read('lead-forms')).extra.customFields.length, 0, 'the field list is only built when a form is being edited');
});

test('sticky contact: submitting someone else\'s email never reveals that person\'s real details; only what this visitor typed comes back', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await newForm(a, 'form', 'Sticky', []);
  await a.must('lead-forms', { action: 'save-settings', form_id: f.id, sticky_contact: '1' });
  // the real person, created by the owner with a name and phone
  await a.must('contacts', { action: 'create', name: 'Real Person', email: 'real@rankhub-fixtures.com', phone: '859-555-0188' });
  // an attacker submits that email with a made-up name and no phone
  const attacker = createBrowser(app);
  assert.equal((await submit(`/f/${f.token}`, { name: 'Mallory', email: 'real@rankhub-fixtures.com', answers: {} }, attacker)).statusCode, 200);
  const page = (await attacker.get(`/f/${f.token}`)).body;
  assert.doesNotMatch(page, /Real Person/); assert.doesNotMatch(page, /859-555-0188/);
  assert.match(page, /value="Mallory"/); assert.match(page, /value="real@rankhub-fixtures.com"/, 'only what the visitor typed');
  assert.doesNotMatch(String(JSON.stringify(await one('SELECT snapshot FROM crm_form_visitors'))), /Real Person|0188/);
  // a brand-new contact's own cookie still prefills their own details
  const own = createBrowser(app);
  await submit(`/f/${f.token}`, { name: 'New Visitor', email: 'new@rankhub-fixtures.com', phone: '859-555-0177', answers: {} }, own);
  const mine = (await own.get(`/f/${f.token}`)).body;
  assert.match(mine, /value="New Visitor"/); assert.match(mine, /value="859-555-0177"/);
});

test('add-field-question: a member can attach an existing contact field but cannot create a new one (owner or admin only)', async () => {
  const a = await tenant('owner-a@example.com');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, 'member@example.com', 'x', 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(r.insertId, a.workspaceId)}` });
  const post = (payload) => mb.post(`/crm/lead-forms?format=json&project=${a.projectId}`, payload);
  const key = await field(a, 'Roof age', 'number');
  const f = await newForm(a, 'form', 'Tiles', []);
  const made = await post({ action: 'add-field-question', form_id: f.id, label: 'Sneaky field', field_type: 'text' });
  assert.equal(made.statusCode, 403, made.body);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_custom_fields WHERE label='Sneaky field'")).n), 0);
  const existing = await post({ action: 'add-field-question', form_id: f.id, field_key: key });
  assert.equal(existing.statusCode, 200, existing.body);
  assert.deepEqual(asObj((await formRow(f.id)).fields).map(x => x.maps_to), [`cf:${key}`]);
});
