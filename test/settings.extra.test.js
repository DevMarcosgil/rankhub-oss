// test/settings.extra.test.js - lead scoring, the external tracking script (public paths, CSRF-free POST, abuse limits),
// labs, WhatsApp settings, domains for non-agencies, branded-app requests (migration 307). Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const ext = await import('../src/crm/ext-tracking.js');
const scoring = await import('../src/crm/scoring.js');
const core = await import('../src/agency/core.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

test('pure: form fields drop passwords, cards and ID numbers; identity is found; the script has no secrets', () => {
  const { fields, dropped } = ext.cleanFormFields({ name: 'Jo <b>Doe</b>', email: 'jo@rankhub-fixtures.com', password: 'hunter2', 'card number': '4111 1111 1111 1111', note: '4111111111111111', cvv: '123', phone: '555-0100 ', 'bad name!': 'x', obj: { a: 1 } });
  assert.deepEqual(Object.keys(fields).sort(), ['email', 'name', 'phone']);
  assert.equal(fields.name, 'Jo bDoe/b');
  assert.equal(dropped, 6);
  assert.deepEqual(ext.pickIdentity({ first_name: 'Jo', last_name: 'Doe', Email: 'JO@rankhub-fixtures.com', mobile: '555-0100' }), { email: 'jo@rankhub-fixtures.com', phone: '555-0100', name: 'Jo Doe' });
  assert.deepEqual(ext.pickIdentity({ comment: 'hi' }), { email: '', phone: '', name: '' });
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, 'v']));
  assert.equal(Object.keys(ext.cleanFormFields(many).fields).length, ext.MAX_FIELDS);
  const script = ext.trackingScript('a'.repeat(32), 'https://x.test/');
  assert.ok(script.includes('/x/t/') && script.includes('"password"') && !script.includes('undefined'));
  assert.equal(scoring.scoreContact({ tags: new Set(['hot']), source: 'Web', email: 'a@b.c', phone: '', company: '', fields: new Map([['roof_age', '20']]), openStages: new Set(['new lead']), won: false, appointments: 1 }, [
    { kind: 'tag', match_value: 'HOT', points: 10 }, { kind: 'source', match_value: 'web', points: 5 }, { kind: 'has_phone', points: 7 }, { kind: 'field', match_key: 'roof_age', match_value: '20', points: 3 },
    { kind: 'stage', match_value: 'New Lead', points: 2 }, { kind: 'appointment', points: -1 }, { kind: 'won', points: 50 }, { kind: 'tag', match_value: 'hot', points: 99, enabled: 0 }]), 10 + 5 + 3 + 2 - 1);
});

test('lead scoring: rules validated, scores recalculated per project, other workspaces untouched', async () => {
  const a = await tenant(app, 'a@example.com', { plan: 'pro' });
  const b = await tenant(app, 'b@example.com', { plan: 'pro' });
  for (const bad of [{ kind: 'nope', name: 'x', points: 5 }, { kind: 'tag', name: 'x', points: 0, match_value: 't' }, { kind: 'tag', name: 'x', points: 500, match_value: 't' }, { kind: 'tag', name: '', points: 5, match_value: 't' }, { kind: 'tag', name: 'x', points: 5 }, { kind: 'field', name: 'x', points: 5, match_key: 'Bad Key' }]) {
    assert.equal((await a.post('/settings/scoring', bad)).statusCode, 400, JSON.stringify(bad));
  }
  const c1 = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?,?)", [a.workspaceId, a.projectId, 'Hot One', 'hot@rankhub-fixtures.com', '555-0101', 'google']);
  const c2 = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?,?)", [a.workspaceId, a.projectId, 'Cold One', 'manual']);
  const other = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)", [b.workspaceId, b.projectId, 'Other', 'o@rankhub-fixtures.com']);
  await q("INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,'vip')", [a.workspaceId, c1.insertId]);
  assert.equal((await a.post('/settings/scoring', { name: 'VIP', kind: 'tag', match_value: 'vip', points: 20 })).statusCode, 200);
  assert.equal((await a.post('/settings/scoring', { name: 'Has email', kind: 'has_email', points: 5 })).statusCode, 200);
  assert.equal((await a.post('/settings/scoring', { name: 'Google', kind: 'source', match_value: 'google', points: -2 })).statusCode, 200);
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [c1.insertId])).lead_score), 0, 'saving a rule does not recalculate by itself');
  const r = (await a.post('/settings/scoring/recalculate')).json();
  assert.equal(r.changed, 1);
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [c1.insertId])).lead_score), 23);
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [c2.insertId])).lead_score), 0);
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [other.insertId])).lead_score), 0);
  const ruleId = (await one("SELECT id FROM crm_scoring_rules WHERE name = 'VIP'")).id;
  assert.equal((await b.post(`/settings/scoring/${ruleId}/delete`)).statusCode, 404, 'another workspace cannot delete it');
  assert.equal((await b.post('/settings/scoring/recalculate')).statusCode, 200);
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [c1.insertId])).lead_score), 23, 'B\'s recalculation does not touch A');
  assert.equal((await a.post(`/settings/scoring/${ruleId}/delete`)).statusCode, 200);
  await a.post('/settings/scoring/recalculate');
  assert.equal(Number((await one('SELECT lead_score FROM crm_contacts WHERE id = ?', [c1.insertId])).lead_score), 3);
  const member = await addUser(app, a.workspaceId, 'm@example.com', 'member');
  assert.equal((await member.post('/settings/scoring', { name: 'x', kind: 'has_email', points: 1 })).statusCode, 403);
});

test('tracking script: public script and report paths, no cookie or CSRF needed, origin list, rate limits, safe storage', async () => {
  const a = await tenant(app, 'a@example.com', { plan: 'pro' });
  assert.equal((await a.post('/settings/tracking', { enabled: '1' })).statusCode, 404, 'turn it on first');
  assert.equal((await a.post('/settings/tracking/on')).statusCode, 200);
  const t = await ext.trackingFor({ workspaceId: a.workspaceId, projectId: a.projectId });
  assert.match(t.token, /^[a-f0-9]{32}$/);
  const js = await app.inject({ method: 'GET', url: `/x/t/${t.token}.js` });
  assert.equal(js.statusCode, 200);
  assert.match(js.headers['content-type'], /javascript/);
  assert.ok(js.body.includes(t.token));
  assert.equal((await app.inject({ method: 'GET', url: `/x/t/${'0'.repeat(32)}.js` })).statusCode, 404);
  { const r = await app.inject({ method: 'GET', url: '/x/t/short.js' }); assert.ok([302, 404].includes(r.statusCode), 'a non-hex token is not a public path: it is gated (302 to login) or 404'); assert.ok(!r.body.includes('pageview')); }
  const hit = (body, headers = {}, token = t.token) => app.inject({ method: 'POST', url: `/x/t/${token}/hit`, payload: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'text/plain', ...headers } });
  assert.equal((await hit({ kind: 'pageview', page: 'https://site.example/a?secret=1#x', ref: 'https://g.example/' })).statusCode, 200);
  assert.equal((await one("SELECT page_url FROM crm_ext_events WHERE kind = 'pageview'")).page_url, 'https://site.example/a', 'query and fragment are dropped');
  assert.equal((await hit('not json')).statusCode, 400);
  assert.equal((await hit({ kind: 'weird' })).statusCode, 400);
  assert.equal((await hit({ kind: 'pageview' }, {}, '1'.repeat(32))).statusCode, 404);
  // A form with an email makes a contact; secrets are not stored; a repeat email makes none.
  const form = { kind: 'form', page: 'https://site.example/contact', fields: { name: 'Jo Doe', email: 'jo@rankhub-fixtures.com', phone: '555-0100', password: 'hunter2', message: 'Need a roof quote' } };
  assert.equal((await hit(form)).statusCode, 200);
  const contact = await one("SELECT * FROM crm_contacts WHERE workspace_id = ? AND email = 'jo@rankhub-fixtures.com'", [a.workspaceId]);
  assert.equal(contact.source, 'external_form');
  const ev = await one("SELECT payload, contact_id FROM crm_ext_events WHERE kind = 'form'");
  assert.ok(!ev.payload.includes('hunter2'));
  assert.equal(Number(ev.contact_id), Number(contact.id));
  await hit(form);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_contacts WHERE email = 'jo@rankhub-fixtures.com'")).n), 1);
  assert.match((await one("SELECT note FROM crm_ext_events WHERE kind = 'form' ORDER BY id DESC LIMIT 1")).note, /existing contact/);
  // Allowed sites: with a list, an unknown or missing Origin is refused.
  assert.equal((await a.post('/settings/tracking', { enabled: '1', create_contacts: '1', allowed_origins: 'site.example' })).statusCode, 200);
  assert.equal((await hit({ kind: 'pageview' }, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await hit({ kind: 'pageview' })).statusCode, 403);
  const good = await hit({ kind: 'pageview', page: 'https://site.example/' }, { origin: 'https://site.example' });
  assert.equal(good.statusCode, 200);
  assert.equal(good.headers['access-control-allow-origin'], 'https://site.example');
  // Off, and a new address.
  await a.post('/settings/tracking', { enabled: '0', create_contacts: '1', allowed_origins: '' });
  assert.equal((await hit({ kind: 'pageview' })).statusCode, 404);
  await a.post('/settings/tracking', { enabled: '1', create_contacts: '0', allowed_origins: '' });
  await hit({ kind: 'form', fields: { email: 'nocontact@rankhub-fixtures.com' } });
  assert.equal(await one("SELECT id FROM crm_contacts WHERE email = 'nocontact@rankhub-fixtures.com'"), null, 'contact creation can be switched off');
  const fresh = (await a.post('/settings/tracking/token')).json();
  assert.equal((await hit({ kind: 'pageview' })).statusCode, 404, 'the old address died');
  void fresh;
  // Another workspace sees none of this.
  const b = await tenant(app, 'b@example.com', { plan: 'pro' });
  assert.equal((await b.get('/settings/tracking')).json().tracking, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_ext_events WHERE workspace_id = ?', [b.workspaceId])).n), 0);
});

test('tracking script: one address cannot start more than ten contacts an hour', async () => {
  const a = await tenant(app, 'a@example.com', { plan: 'pro' });
  await a.post('/settings/tracking/on');
  const t = await ext.trackingFor({ workspaceId: a.workspaceId, projectId: a.projectId });
  let made = 0;
  for (let i = 0; i < 14; i++) {
    const res = await app.inject({ method: 'POST', url: `/x/t/${t.token}/hit`, payload: JSON.stringify({ kind: 'form', fields: { email: `p${i}@example.com` } }), headers: { 'content-type': 'text/plain' } });
    assert.equal(res.statusCode, 200);
  }
  made = Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ?', [a.workspaceId])).n);
  assert.equal(made, 10);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_ext_events WHERE kind = 'form'")).n), 14, 'the reports are still recorded');
});

test('labs, WhatsApp and domains', async () => {
  const a = await tenant(app, 'a@example.com', { plan: 'pro' });
  assert.equal((await a.get('/settings/labs')).json().labs[0].on, true);
  assert.equal((await a.post('/settings/labs', { key: 'workspace_switcher', on: '0' })).statusCode, 200);
  assert.equal((await a.get('/settings/labs')).json().labs[0].on, false);
  assert.equal((await a.post('/settings/labs', { key: 'made_up', on: '1' })).statusCode, 400);
  assert.equal((await a.post('/settings/whatsapp', { enabled: '1', display_number: 'call me', business_name: 'X' })).statusCode, 400);
  assert.equal((await a.post('/settings/whatsapp', { enabled: '1', display_number: '+1 555 0100', business_name: 'Acme' })).statusCode, 200);
  assert.equal((await a.get('/settings/whatsapp')).json().wa.provider_status, 'not_connected');
  assert.equal((await a.post('/settings/whatsapp/templates', { name: 'Bad Name', body: 'x' })).statusCode, 400);
  assert.equal((await a.post('/settings/whatsapp/templates', { name: 'order_ready', body: 'Your order is ready.', status: 'approved' })).statusCode, 200);
  const tid = (await one('SELECT id FROM crm_whatsapp_templates')).id;
  const b = await tenant(app, 'b@example.com', { plan: 'pro' });
  await b.post(`/settings/whatsapp/templates/${tid}/delete`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_whatsapp_templates')).n), 1, 'another workspace cannot delete it');
  assert.equal((await b.get('/settings/whatsapp')).json().templates.length, 0);
  // Domains: site and email for anyone, app only for an agency.
  assert.equal((await a.post('/settings/domains', { domain: 'www.acme.example', purpose: 'app' })).statusCode, 403);
  const d = (await a.post('/settings/domains', { domain: 'www.acme.example', purpose: 'site' })).json();
  assert.equal(d.purpose, 'site');
  assert.equal((await b.post('/settings/domains', { domain: 'www.acme.example', purpose: 'site' })).statusCode, 409);
  const real = core.deps.resolveTxt;
  try { core.deps.resolveTxt = async () => [[d.verify_token]]; assert.equal((await b.post(`/settings/domains/${d.id}/verify`)).statusCode, 404); assert.equal((await a.post(`/settings/domains/${d.id}/verify`)).json().verified, true); } finally { core.deps.resolveTxt = real; }
});

test('branded app request: agency owner only, validated, recorded and nothing built', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const admin = await addUser(app, a.workspaceId, 'admin@example.com', 'admin');
  const body = { platform: 'ios', app_name: 'Bright Roof', bundle_id: 'com.brightroof.app', icon_url: 'https://cdn.example.com/i.png' };
  assert.equal((await admin.post('/agency/app-requests', body)).statusCode, 403);
  for (const bad of [{ platform: 'palm' }, { bundle_id: 'nodots' }, { icon_url: 'http://x.example/i.png' }, { app_name: '' }]) assert.equal((await a.post('/agency/app-requests', { ...body, ...bad })).statusCode, 400, JSON.stringify(bad));
  const r = (await a.post('/agency/app-requests', body)).json();
  assert.equal(r.status, 'requested');
  assert.equal((await one('SELECT status FROM app_build_requests WHERE id = ?', [r.id])).status, 'requested');
  const plain = await tenant(app, 'plain@example.com', { plan: 'pro' });
  assert.equal((await plain.post('/agency/app-requests', body)).statusCode, 403);
});

test('launchpad videos: only validated https links become players; owner/admin add them; they show on the step', async () => {
  const { videoEmbed } = await import('../src/launchpad-video.js');
  assert.deepEqual(videoEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { kind: 'embed', src: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ' });
  assert.deepEqual(videoEmbed('https://youtu.be/dQw4w9WgXcQ'), { kind: 'embed', src: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ' });
  assert.deepEqual(videoEmbed('https://vimeo.com/123456789'), { kind: 'embed', src: 'https://player.vimeo.com/video/123456789' });
  assert.deepEqual(videoEmbed('https://cdn.example.com/a/b.mp4?x=1').kind, 'file');
  for (const bad of ['http://youtu.be/dQw4w9WgXcQ', 'javascript:alert(1)', 'https://evil.example/page.html', 'https://youtube.com/watch?v=x"onload=1', 'https://user:pw@youtu.be/dQw4w9WgXcQ', 'https://vimeo.com/abc', '']) assert.equal(videoEmbed(bad), null, bad);
  const a = await tenant(app, 'a@example.com', { plan: 'pro' });
  const good = { step_key: 'form', title: 'How forms work', url: 'https://youtu.be/dQw4w9WgXcQ' };
  assert.equal((await a.post('/crm/launchpad/videos', { ...good, url: 'https://evil.example/x.html' })).statusCode, 400);
  assert.equal((await a.post('/crm/launchpad/videos', { ...good, step_key: 'nope' })).statusCode, 400);
  assert.equal((await a.post('/crm/launchpad/videos', { ...good, title: '' })).statusCode, 400);
  const member = await addUser(app, a.workspaceId, 'm@example.com', 'member');
  assert.equal((await member.post('/crm/launchpad/videos', good)).statusCode, 403);
  const added = (await a.post('/crm/launchpad/videos', good)).json();
  const page = await a.b.get(`/crm/launchpad?project=${a.projectId}`);
  assert.equal(page.statusCode, 200);
  const pageForm = await a.b.get(`/crm/launchpad?project=${a.projectId}&group=website`);
  assert.match(pageForm.body, /data-kind="embed" data-src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ"/);
  assert.match(pageForm.body, /data-lp-tour=/);
  const b = await tenant(app, 'b@example.com', { plan: 'pro' });
  assert.equal((await b.post(`/crm/launchpad/videos/${added.id}/delete`)).statusCode, 404, 'another workspace cannot remove it');
  assert.ok(!(await b.b.get(`/crm/launchpad?project=${b.projectId}&group=website`)).body.includes('dQw4w9WgXcQ'));
  assert.equal((await a.post(`/crm/launchpad/videos/${added.id}/delete`)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM launchpad_videos')).n), 0);
});
