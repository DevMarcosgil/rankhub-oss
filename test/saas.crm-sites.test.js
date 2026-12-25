// GHL lane batch B6: surveys (steps, conditional questions, scoring, optional opportunity, redirect), question
// builder, trigger links (personal keys, clicks, tag, workflow trigger), URL redirect lists (export, loop guard,
// live check with a stubbed fetch), QR codes, pages and roles.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const sites = await import('../src/crm/sites.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}

test('survey: questions by builder, steps, conditional question ignored when hidden, score stored, no opportunity, survey trigger', async () => {
  const a = await tenant('owner-a@example.com');
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const s = await a.must('lead-forms', { action: 'create', title: 'Roof check', stage_id: stage, form_type: 'survey' });
  await a.must('lead-forms', { action: 'add-question', form_id: s.id, label: 'Roof type', type: 'select', options: 'Shingle|5, Metal|10, Not sure|0', required: '1' });
  await a.must('lead-forms', { action: 'add-question', form_id: s.id, label: 'Leaking now', type: 'checkbox', step: '2' });
  await a.must('lead-forms', { action: 'add-question', form_id: s.id, label: 'Where is the leak', type: 'text', required: '1', step: '2', show_key: 'leaking_now', show_value: 'yes' });
  const view = await a.read('lead-forms', '&tab=surveys');
  const form = view.extra.forms[0];
  assert.equal(form.form_type, 'survey'); assert.equal(form.create_opportunity, 0);
  assert.deepEqual(form.fields.map(f => f.key), ['roof_type', 'leaking_now', 'where_is_the_leak']);
  assert.deepEqual(form.fields[0].points, { Shingle: 5, Metal: 10, 'Not sure': 0 });
  const page = await createBrowser(app).get(form.path);
  assert.match(page.body, /data-step="2"/); assert.match(page.body, /data-show-key="q_leaking_now"/);
  const v = createBrowser(app);
  // Not leaking: the conditional required question is skipped, not demanded.
  const r1 = await v.post(form.path, { name: 'Sam Survey', email: 'sam@example.com', request_key: randomUUID(), answers: { roof_type: 'Metal', leaking_now: false } }, { accept: 'application/json' });
  assert.equal(r1.statusCode, 200, r1.body);
  // Leaking: now the conditional question is required.
  const r2 = await v.post(form.path, { name: 'Sky Survey', email: 'sky@example.com', request_key: randomUUID(), answers: { roof_type: 'Shingle', leaking_now: true } }, { accept: 'application/json' });
  assert.equal(r2.statusCode, 400);
  const r3 = await v.post(form.path, { name: 'Sky Survey', email: 'sky@example.com', request_key: randomUUID(), answers: { roof_type: 'Shingle', leaking_now: true, where_is_the_leak: 'Kitchen ceiling' } }, { accept: 'application/json' });
  assert.equal(r3.statusCode, 200, r3.body);
  const subs = (await a.read('lead-forms', '&tab=submissions')).extra.submissions;
  assert.deepEqual(subs.map(x => x.score).sort(), [10, 5]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities')).n), 0, 'surveys create no opportunity by default');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_activity WHERE action='survey.submitted'")).n), 2);
  // Redirect after submit for a plain form.
  const f = await a.must('lead-forms', { action: 'create', title: 'Contact us', stage_id: stage });
  const fRow = (await a.read('lead-forms')).extra.forms.find(x => x.id === f.id);
  await a.must('lead-forms', { action: 'update', form_id: f.id, title: 'Contact us', stage_id: stage, locale: 'en', thank_you: 'Thanks', redirect_url: 'https://example.com/thanks', fields: '[]' });
  const html = await createBrowser(app).request({ method: 'POST', url: fRow.path, payload: new URLSearchParams({ name: 'Web Lead', email: 'web@example.com', request_key: randomUUID() }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(html.statusCode, 303); assert.equal(html.headers.location, 'https://example.com/thanks');
  assert.equal((await a.act('lead-forms', { action: 'update', form_id: f.id, title: 'x', stage_id: stage, locale: 'en', thank_you: 'x', redirect_url: 'javascript:alert(1)', fields: '[]' })).statusCode, 400);
  assert.match((await a.read('lead-forms')).extra.forms.find(x => x.id === f.id).embed, /<iframe src="http/);
});

test('trigger links: personal key ties a click to the contact, tags it and starts a workflow; tampered keys count anonymously', async () => {
  const a = await tenant('owner-a@example.com');
  const link = await a.must('trigger-links', { action: 'save-link', name: 'Book now', target_url: 'https://acmeroofing.example/book', add_tag: 'clicked-book' });
  assert.match(link.code, /^[a-f0-9]{10}$/);
  assert.equal((await a.act('trigger-links', { action: 'save-link', name: 'Bad', target_url: 'javascript:alert(1)' })).statusCode, 400);
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Clicked' });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, definition: JSON.stringify({ trigger: { type: 'trigger_link_clicked' }, steps: [{ id: 'n', type: 'add_note', config: { body: 'Clicked the booking link' } }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await a.must('contacts', { action: 'create', name: 'Jo Click', phone: '859-555-0177' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'sms' });
  const d = await a.must('conversations', { action: 'draft', conversation_id: conv.id, body: `Book here: {{link.${link.code}}}` });
  const body = (await one('SELECT body FROM crm_messages WHERE id=?', [d.id])).body;
  const url = new URL(body.replace('Book here: ', ''));
  assert.equal(url.pathname, `/l/${link.code}`); assert.match(url.searchParams.get('k'), new RegExp(`^${c.id}\\.[a-f0-9]{20}$`));
  const visitor = createBrowser(app);
  const r = await visitor.get(`${url.pathname}${url.search}`);
  assert.equal(r.statusCode, 302); assert.equal(r.headers.location, 'https://acmeroofing.example/book');
  assert.ok(await one("SELECT 1 FROM crm_contact_tags WHERE contact_id=? AND tag='clicked-book'", [c.id]));
  const { tick } = await import('../src/jobs.js');
  for (let i = 0; i < 4; i++) await tick({ budgetMs: 10000, limit: 50 });
  assert.equal((await one('SELECT body FROM crm_notes WHERE contact_id=?', [c.id])).body, 'Clicked the booking link');
  // A forged key for another contact is not trusted.
  const r2 = await visitor.get(`/l/${link.code}?k=${c.id + 1}.${'0'.repeat(20)}`);
  assert.equal(r2.statusCode, 302);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_link_clicks WHERE contact_id IS NULL')).n), 1);
  assert.equal(Number((await one('SELECT clicks FROM crm_trigger_links WHERE id=?', [link.id])).clicks), 2);
  assert.equal((await visitor.get('/l/0000000000')).statusCode, 404);
  const stats = (await a.read('trigger-links', `&link=${link.id}`)).extra.stats;
  assert.equal(stats.find(x => x.contact_id === c.id).contact_name, 'Jo Click');
});

test('URL redirects: owner manages, loop guard, exports, live check against a stubbed site; QR codes with tracking', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('url-redirects', { action: 'save-redirect', source_path: '/a', target_url: '/b' })).statusCode, 403);
  await a.must('url-redirects', { action: 'save-redirect', source_path: 'https://owner-a.example/old-roof', target_url: '/roof-repair', status_code: '301' });
  await a.must('url-redirects', { action: 'save-redirect', source_path: '/promo', target_url: 'https://acmeroofing.example/fall', status_code: '302' });
  assert.equal((await a.act('url-redirects', { action: 'save-redirect', source_path: '/roof-repair', target_url: '/old-roof' })).statusCode, 409, 'loop refused');
  assert.equal((await a.act('url-redirects', { action: 'save-redirect', source_path: '/x', target_url: '/x' })).statusCode, 400);
  const ex = (await a.read('url-redirects', '&export=apache')).extra.exported.text;
  assert.match(ex, /RewriteRule \^old-roof\$ \/roof-repair \[R=301,L\]/);
  assert.match((await a.read('url-redirects', '&export=nginx')).extra.exported.text, /location = \/promo \{ return 302 https:\/\/acmeroofing.example\/fall; \}/);
  const fake = async (u) => ({ status: u.endsWith('/old-roof') ? 301 : 200, headers: { get: (h) => (h === 'location' && u.endsWith('/old-roof') ? '/roof-repair' : null) } });
  const res = await sites.checkRedirects(a.scope, 'owner-a.example', { fetchFn: fake });
  assert.equal(res.checked, 2); assert.equal(res.ok, 1);
  const rows = (await a.read('url-redirects')).extra.rows;
  assert.equal(rows.find(r => r.source_path === '/old-roof').last_check_status, 'ok');
  assert.equal(rows.find(r => r.source_path === '/promo').last_check_status, 'missing');
  const qr = await a.must('qr-codes', { action: 'save-qr', name: 'Yard sign', target_url: 'https://acmeroofing.example', track: '1' });
  assert.match(qr.target_url, /\/l\/[a-f0-9]{10}$/, 'tracked QR points at a trigger link');
  const page = await a.b.get(`/crm/qr-codes?project=${a.projectId}`);
  assert.match(page.body, /data-qr="http/);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('url-redirects')).extra.rows.length, 0);
  assert.equal((await b.act('qr-codes', { action: 'delete-qr', qr_id: qr.id })).statusCode, 404);
});

test('Sites and Marketing pages render with GHL-style tabs and empty states', async () => {
  const a = await tenant('owner-a@example.com');
  const pages = {
    '/crm/forms': ['Forms', 'Surveys', 'Submissions', 'QR Codes', 'URL Redirects', 'No forms yet'],
    '/crm/forms?tab=surveys': ['No surveys yet', '\\+ Add survey'],
    '/crm/forms?tab=submissions': ['No submissions yet'],
    '/crm/trigger-links': ['Trigger Links', 'No trigger links yet'],
    '/crm/qr-codes': ['No QR codes yet'],
    '/crm/url-redirects': ['No redirects yet', 'Export .htaccess'],
  };
  for (const [path, labels] of Object.entries(pages)) {
    const r = await a.b.get(`${path}${path.includes('?') ? '&' : '?'}project=${a.projectId}`);
    assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 200)}`);
    for (const l of labels) assert.match(r.body, new RegExp(l), `${path} shows ${l}`);
  }
});
