// GHL-compatible CRM endpoints and MCP tools over the native CRM (api-parity batch 3). Shapes, scoping, write scope,
// CSRF (sessions only), audit rows, send disabled, and no call to GoHighLevel (fetch is stubbed and counted).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { GHL_TOOLS } = await import('../src/api/mcp-tools.js');

let outbound = [];
const realFetch = globalThis.fetch;
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`outbound fetch in test: ${url}`); };
});
after(async () => { globalThis.fetch = realFetch; await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); outbound = []; });

async function account(email, scopes = ['read', 'run', 'write', 'publish']) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  return { key, H: { authorization: `Bearer ${key}` }, user, project, browser };
}
async function addKey(a, scopes) {
  const mint = await a.browser.post('/settings/api-keys', { name: `k-${scopes.join('-')}`, scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [a.user.workspace_id]);
  return { authorization: `Bearer ${key}` };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: r.isError, body: JSON.parse(r.content[0].text) };
}
const call = (H, method, url, payload) => app.inject({ method, url, headers: H, payload });

test('contacts: create, get, search, update, tags, notes, tasks, upsert, archive in GHL shapes', async () => {
  const a = await account('ghl1@example.com');
  const L = String(a.project.id);
  const c = await call(a.H, 'POST', '/api/v1/ghl/contacts/', { locationId: L, firstName: 'Test', lastName: 'Person', email: 'test.person@rankhub-fixtures.com', phone: '555-0100', companyName: 'Acme', tags: ['Lead', 'roof'] });
  assert.equal(c.statusCode, 200, c.body);
  const contact = c.json().contact;
  assert.equal(contact.firstName, 'Test');
  assert.equal(contact.lastName, 'Person');
  assert.equal(contact.locationId, L);
  assert.deepEqual(contact.tags, ['lead', 'roof']);
  const id = contact.id;
  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/contacts/${id}`)).json().contact.email, 'test.person@rankhub-fixtures.com');
  const found = (await call(a.H, 'POST', '/api/v1/ghl/contacts/search', { locationId: L, query: 'Acme' })).json();
  assert.equal(found.total, 1);
  assert.equal(found.contacts[0].id, id);
  assert.equal((await call(a.H, 'POST', '/api/v1/ghl/contacts/search', { locationId: L, filters: [{ field: 'tags', operator: 'eq', value: 'roof' }] })).json().total, 1);
  const up = (await call(a.H, 'PUT', `/api/v1/ghl/contacts/${id}`, { companyName: 'Acme Roofing' })).json();
  assert.equal(up.succeded, true);
  assert.equal(up.contact.companyName, 'Acme Roofing');
  assert.equal(up.contact.name, 'Test Person', 'name kept when not sent');
  assert.deepEqual((await call(a.H, 'POST', `/api/v1/ghl/contacts/${id}/tags`, { tags: ['VIP'] })).json().tags.sort(), ['lead', 'roof', 'vip']);
  assert.deepEqual((await call(a.H, 'DELETE', `/api/v1/ghl/contacts/${id}/tags`, { tags: ['lead'] })).json().tags.sort(), ['roof', 'vip']);
  const note = (await call(a.H, 'POST', `/api/v1/ghl/contacts/${id}/notes`, { body: 'Called, wants a quote' })).json().note;
  assert.ok(note.id);
  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/contacts/${id}/notes`)).json().notes[0].body, 'Called, wants a quote');
  const task = (await call(a.H, 'POST', `/api/v1/ghl/contacts/${id}/tasks`, { title: 'Send quote', dueDate: '2030-01-15' })).json().task;
  assert.equal(task.completed, false);
  assert.match(task.dueDate, /^2030-01-15T/);
  const done = (await call(a.H, 'PUT', `/api/v1/ghl/contacts/${id}/tasks/${task.id}/completed`, { completed: true })).json().task;
  assert.equal(done.completed, true);
  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/contacts/${id}/tasks`)).json().tasks.length, 1);
  const again = (await call(a.H, 'POST', '/api/v1/ghl/contacts/upsert', { locationId: L, email: 'TEST.person@rankhub-fixtures.com', phone: '555-0199' })).json();
  assert.equal(again.new, false);
  assert.equal(again.contact.id, id);
  const fresh = (await call(a.H, 'POST', '/api/v1/ghl/contacts/upsert', { locationId: L, name: 'Other One', email: 'other@rankhub-fixtures.com' })).json();
  assert.equal(fresh.new, true);
  const del = (await call(a.H, 'DELETE', `/api/v1/ghl/contacts/${id}`)).json();
  assert.equal(del.archived, true);
  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/contacts/${id}`)).json().contact.archived, true, 'soft delete only');
  // Every write is audited with the key id, never with contact data.
  const audits = await q('SELECT action, detail FROM crm_activity WHERE workspace_id = ? AND action LIKE "api.ghl.%"', [a.user.workspace_id]);
  assert.ok(audits.length >= 9, `audited writes: ${audits.length}`);
  assert.ok(audits.every((r) => /^key #\d+ (POST|PUT|DELETE) \/api\/v1\/ghl\//.test(r.detail)));
  assert.ok(!audits.some((r) => /example\.com|Acme|555-/.test(r.detail)), 'no PII in the audit detail');
  assert.equal(outbound.length, 0);
});

test('opportunities, pipelines, locations, custom fields, tags, calendars, conversations, forms', async () => {
  const a = await account('ghl2@example.com');
  const L = String(a.project.id);
  const contact = (await call(a.H, 'POST', '/api/v1/ghl/contacts/', { locationId: L, name: 'Deal Contact', email: 'deal@rankhub-fixtures.com', tags: ['hot'] })).json().contact;
  const pipes = (await call(a.H, 'GET', `/api/v1/ghl/opportunities/pipelines?locationId=${L}`)).json().pipelines;
  assert.equal(pipes.length, 1);
  assert.ok(pipes[0].stages.length >= 3);
  const [s1, s2] = pipes[0].stages;
  const opp = (await call(a.H, 'POST', '/api/v1/ghl/opportunities/', { locationId: L, contactId: contact.id, name: 'Roof replacement', monetaryValue: 12500.5, pipelineStageId: s1.id })).json().opportunity;
  assert.equal(opp.monetaryValue, 12500.5);
  assert.equal(opp.pipelineStageId, s1.id);
  assert.equal(opp.status, 'open');
  const moved = (await call(a.H, 'PUT', `/api/v1/ghl/opportunities/${opp.id}`, { pipelineStageId: s2.id, monetaryValue: 13000 })).json().opportunity;
  assert.equal(moved.pipelineStageId, s2.id);
  assert.equal(moved.monetaryValue, 13000);
  const won = (await call(a.H, 'PUT', `/api/v1/ghl/opportunities/${opp.id}/status`, { status: 'won' })).json();
  assert.equal(won.opportunity.status, 'won');
  assert.equal((await call(a.H, 'PUT', `/api/v1/ghl/opportunities/${opp.id}/status`, { status: 'nope' })).statusCode, 400);
  const search = (await call(a.H, 'GET', `/api/v1/ghl/opportunities/search?location_id=${L}&q=Roof`)).json();
  assert.equal(search.meta.total, 1);
  assert.equal(search.opportunities[0].contact.name, 'Deal Contact');
  assert.equal((await call(a.H, 'POST', '/api/v1/ghl/opportunities/search', { locationId: L, status: 'won' })).json().meta.total, 1);

  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/locations/${L}`)).json().location.domain, 'acmeroofing.example');
  assert.equal((await call(a.H, 'GET', '/api/v1/ghl/locations/search')).json().locations.length, 1);
  const fields = (await call(a.H, 'GET', `/api/v1/ghl/locations/${L}/customFields`)).json().customFields;
  assert.ok(fields.some((f) => f.fieldKey === 'contact.email'));
  assert.deepEqual((await call(a.H, 'GET', `/api/v1/ghl/locations/${L}/tags`)).json().tags.map((t) => t.name), ['hot']);

  await call(a.H, 'POST', `/api/v1/ghl/contacts/${contact.id}/tasks`, { title: 'Site visit', dueDate: new Date(Date.now() + 86400000).toISOString() });
  const cals = (await call(a.H, 'GET', `/api/v1/ghl/calendars/?locationId=${L}`)).json().calendars;
  assert.equal(cals[0].id, 'rankhub-follow-ups');
  const events = (await call(a.H, 'GET', `/api/v1/ghl/calendars/events?locationId=${L}`)).json().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].title, 'Site visit');
  assert.equal(events[0].contactId, contact.id);

  await call(a.H, 'POST', `/api/v1/ghl/contacts/${contact.id}/notes`, { body: 'Left a voicemail' });
  const convs = (await call(a.H, 'GET', `/api/v1/ghl/conversations/search?locationId=${L}`)).json().conversations;
  assert.equal(convs[0].contactId, contact.id);
  const msgs = (await call(a.H, 'GET', `/api/v1/ghl/conversations/${convs[0].id}/messages`)).json().messages.messages;
  assert.equal(msgs[0].body, 'Left a voicemail');
  const send = await call(a.H, 'POST', '/api/v1/ghl/conversations/messages', { contactId: contact.id, type: 'SMS', message: 'hi' });
  assert.equal(send.statusCode, 403);
  assert.equal(send.json().error, 'send_disabled');
  assert.equal((await call(a.H, 'GET', `/api/v1/ghl/forms/?locationId=${L}`)).json().total, 0);
  assert.equal(outbound.length, 0);
});

test('scoping and gates: other workspaces 404, read keys cannot write, sessions need CSRF, Bearer does not', async () => {
  const a = await account('ghl3a@example.com');
  const b = await account('ghl3b@example.com');
  const mine = (await call(a.H, 'POST', '/api/v1/ghl/contacts/', { locationId: String(a.project.id), name: 'Mine Only' })).json().contact;
  assert.equal((await call(b.H, 'GET', `/api/v1/ghl/contacts/${mine.id}`)).statusCode, 404);
  assert.equal((await call(b.H, 'PUT', `/api/v1/ghl/contacts/${mine.id}`, { name: 'Hijack' })).statusCode, 404);
  assert.equal((await call(b.H, 'POST', '/api/v1/ghl/contacts/search', { locationId: String(a.project.id) })).statusCode, 404, 'a foreign locationId is refused');

  const ro = await addKey(a, ['read']);
  assert.equal((await call(ro, 'GET', `/api/v1/ghl/contacts/${mine.id}`)).statusCode, 200);
  assert.equal((await call(ro, 'POST', '/api/v1/ghl/contacts/search', {})).statusCode, 200, 'search is a read');
  assert.equal((await call(ro, 'POST', '/api/v1/ghl/contacts/', { name: 'No' })).statusCode, 403);
  assert.equal((await call(ro, 'POST', `/api/v1/ghl/contacts/${mine.id}/tags`, { tags: ['x'] })).statusCode, 403);
  const run = await addKey(a, ['read', 'run']);
  assert.equal((await call(run, 'POST', '/api/v1/ghl/contacts/', { name: 'No' })).statusCode, 403, 'run scope is not write');
  // The same rule now covers CRM writes through the generic tool runner.
  const viaTool = await call(run, 'POST', '/api/v1/tools/crm/contacts', { run: true, action: 'create', params: { name: 'No' } });
  assert.equal(viaTool.statusCode, 403);

  // A signed-in session without the CSRF token is refused; a Bearer key never needs one.
  const csrfless = await app.inject({ method: 'POST', url: '/api/v1/ghl/contacts/', headers: { cookie: a.browser.cookie(), 'content-type': 'application/json' }, payload: { name: 'Session write' } });
  assert.equal(csrfless.statusCode, 403);
  assert.equal(csrfless.json().error, 'csrf_invalid');
  assert.equal((await call(a.H, 'POST', '/api/v1/ghl/contacts/', { name: 'Bearer write' })).statusCode, 200);
  assert.equal(outbound.length, 0);
});

test('field-job writes through the tool runner need the write scope, like CRM records', async () => {
  const a = await account('ghlfield@example.com');
  await setWorkspaceApps(a.user.workspace_id, ['field'], { source: 'owner' });
  const run = await addKey(a, ['read', 'run']);
  const body = { project: a.project.id, run: true, action: 'create', params: { customer_name: 'Zebulon Quarry' } };
  const refused = await call(run, 'POST', '/api/v1/tools/field/board', body);
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id = ?', [a.user.workspace_id])).n, 0);
  const write = await addKey(a, ['read', 'run', 'write']);
  const made = await call(write, 'POST', '/api/v1/tools/field/board', body);
  assert.equal(made.statusCode, 200, made.body);
  assert.match(made.json().result.job_code, /^\d{2}-01-Quarry$/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id = ?', [a.user.workspace_id])).n, 1);
  // Reads stay reads: without "run": true the same key only reads the board, and gets it.
  assert.equal((await call(run, 'POST', '/api/v1/tools/field/board', { project: a.project.id })).statusCode, 200);
});

test('PUT that sets a new amount and moves into Won gives the field job the new amount', async () => {
  const a = await account('ghlwon@example.com');
  const L = String(a.project.id);
  const contact = (await call(a.H, 'POST', '/api/v1/ghl/contacts/', { locationId: L, name: 'Rowena Fitchett' })).json().contact;
  const [s1] = (await call(a.H, 'GET', `/api/v1/ghl/opportunities/pipelines?locationId=${L}`)).json().pipelines[0].stages;
  const won = await one("SELECT id FROM crm_stages WHERE workspace_id=? AND kind='won' AND pipeline_id=(SELECT pipeline_id FROM crm_stages WHERE id=?)", [a.user.workspace_id, Number(s1.id)]);
  const opp = (await call(a.H, 'POST', '/api/v1/ghl/opportunities/', { locationId: L, contactId: contact.id, name: 'Fitchett reroof', monetaryValue: 12500, pipelineStageId: s1.id })).json().opportunity;
  const put = await call(a.H, 'PUT', `/api/v1/ghl/opportunities/${opp.id}`, { pipelineStageId: String(won.id), monetaryValue: 14000 });
  assert.equal(put.statusCode, 200, put.body);
  const job = await one('SELECT * FROM field_jobs WHERE opportunity_id=?', [Number(opp.id)]);
  assert.ok(job, 'the won deal has a job');
  assert.equal(Number(job.price_cents), 1400000, 'the job carries the amount from the same PUT');
});

test('MCP: GHL tool names map onto /api/v1/ghl and keep the gates', async () => {
  const a = await account('ghl4@example.com');
  for (const name of ['contacts_get-contact', 'contacts_get-contacts', 'contacts_create-contact', 'contacts_update-contact', 'contacts_add-tags', 'contacts_remove-tags', 'contacts_get-all-tasks', 'opportunities_search-opportunity', 'opportunities_get-pipelines', 'opportunities_get-opportunity', 'opportunities_update-opportunity', 'calendars_get-calendar-events', 'conversations_search-conversation', 'conversations_get-messages', 'conversations_send-a-new-message', 'locations_get-location', 'locations_get-custom-fields', 'list_locations']) {
    assert.ok(GHL_TOOLS[name], `MCP misses ${name}`);
  }
  const created = await mcp(a.H, 'contacts_create-contact', { firstName: 'Mcp', lastName: 'Contact', email: 'mcp@rankhub-fixtures.com' });
  assert.equal(created.isError, false);
  const id = created.body.contact.id;
  assert.deepEqual((await mcp(a.H, 'contacts_add-tags', { contactId: id, tags: ['a', 'b'] })).body.tags, ['a', 'b']);
  assert.deepEqual((await mcp(a.H, 'contacts_remove-tags', { contactId: id, tags: ['a'] })).body.tags, ['b']);
  assert.equal((await mcp(a.H, 'contacts_get-contacts', { query: 'Mcp' })).body.total, 1);
  assert.equal((await mcp(a.H, 'locations_get-custom-fields', {})).isError, false);
  assert.equal((await mcp(a.H, 'list_locations', {})).body.locations.length, 1);
  const pipes = (await mcp(a.H, 'opportunities_get-pipelines', {})).body.pipelines;
  const opp = await mcp(a.H, 'opportunities_create-opportunity', { contactId: id, name: 'Gutters', monetaryValue: 900, pipelineStageId: pipes[0].stages[0].id });
  assert.equal(opp.body.opportunity.monetaryValue, 900);
  const upd = await mcp(a.H, 'opportunities_update-opportunity', { id: opp.body.opportunity.id, pipelineStageId: pipes[0].stages[1].id });
  assert.equal(upd.body.opportunity.pipelineStageId, pipes[0].stages[1].id);
  const send = await mcp(a.H, 'conversations_send-a-new-message', { contactId: id, message: 'hi' });
  assert.equal(send.isError, true);
  assert.equal(send.body.error, 'send_disabled');
  const ro = await addKey(a, ['read']);
  const denied = await mcp(ro, 'contacts_create-contact', { name: 'Nope' });
  assert.equal(denied.isError, true, 'a read key cannot write through MCP either');
  assert.equal(outbound.length, 0);
});
