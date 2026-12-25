import { grantTestApps } from './helpers.js';
// test/crm.contacts-w11.api.test.js — the W1.1 contacts and tags work through the API and MCP: the list read with sort, page size and filters,
// the GoHighLevel shape with the new fields, tags, merge and not-a-duplicate, the confirm rule on MCP writes, and tenant isolation.
// Needs MariaDB. Names and addresses are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { MCP_TOOLS, R14_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const { hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

let seq = 0;
async function account(scopes = ['read', 'run', 'write', 'publish']) {
  seq += 1;
  const email = `w11-api${seq}@example.com`;
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: `Wen ${seq}`, workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['crm']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, payload });
  const mate = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [user.workspace_id, `w11mate${seq}@example.com`, 'Morgan Member', hashPassword('longenough123'), 'member'])).insertId);
  return { H, call, user, project, browser, mate, key };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: r.isError, body: JSON.parse(r.content[0].text) };
}
const tool = (a, path, body) => a.call('POST', `/api/v1/tools/crm/${path}`, { project: a.project.id, ...body });
const ghl = (a, body) => a.call('POST', '/api/v1/ghl/contacts/', { locationId: String(a.project.id), ...body });
const names = (res) => res.json().extra.contacts.map((c) => c.name);

test('Tools API: the contacts list reads with sort, page size, page and filters, and says how many pages', async () => {
  const a = await account();
  for (const n of ['Cam C', 'Abe A', 'Bea B']) await ghl(a, { firstName: n.split(' ')[0], lastName: n.split(' ')[1], email: `${n[0]}@example.com` });
  const asc = await tool(a, 'contacts', { params: { sort: 'name:asc' } });
  assert.equal(asc.statusCode, 200, asc.body.slice(0, 300));
  assert.deepEqual(names(asc), ['Abe A', 'Bea B', 'Cam C']);
  assert.deepEqual(names(await tool(a, 'contacts', { params: { sort: 'name:desc' } })), ['Cam C', 'Bea B', 'Abe A']);
  const p = (await tool(a, 'contacts', { params: { sort: 'name:asc', size: 25 } })).json().extra.paging;
  assert.deepEqual({ size: p.size, total: p.total, pages: p.pages, page: p.page }, { size: 25, total: 3, pages: 1, page: 1 });
  assert.deepEqual(names(await tool(a, 'contacts', { params: { adv: JSON.stringify([[{ field: 'name', op: 'starts_with', value: 'Bea' }]]) } })), ['Bea B']);
  assert.deepEqual(names(await tool(a, 'contacts', { params: { search: 'Abe' } })), ['Abe A']);
});

test('Tools API: other emails, phones, birthday, owner and a picture write and read; a read-only key writes nothing', async () => {
  const a = await account();
  const made = await tool(a, 'contacts', { run: true, action: 'create', params: { name: 'Api Person', email: 'api.person@example.com', birthday: '1982-04-04', owner_id: a.mate, extra_email: ['alt@example.com'], extra_phone: ['859-555-0188'], extra_phone_label: ['Cell'] } });
  assert.equal(made.statusCode, 200, made.body.slice(0, 300));
  const id = made.json().result.id;
  const c = await one('SELECT * FROM crm_contacts WHERE id=?', [id]);
  assert.equal(c.owner_id, a.mate); assert.equal(JSON.parse(c.extra_phones)[0].label, 'Cell');
  const ex = await tool(a, 'contacts', { params: { contact: id } });
  const sel = ex.json().extra.selected; assert.equal(sel.birthday_str, '1982-04-04');
  const ro = await a.browser.post('/settings/api-keys', { name: 'ro', scopes: ['read'], expires_days: '90' });
  const roH = { authorization: `Bearer ${(ro.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0]}` };
  for (const [action, params] of [['update', { contact_id: id, revision: 1, birthday: '1990-01-01' }], ['save-extras', { contact_id: id, remove_photo: '1' }], ['merge', { keep_id: id, merge_ids: '1' }], ['save-list-prefs', { page_size: 25 }], ['save-contact-config', { autosave: '1' }]]) {
    const r = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/contacts', headers: roH, payload: { project: a.project.id, run: true, action, params } });
    assert.equal(r.statusCode, 403, `${action}: ${r.statusCode}`);
  }
  assert.equal((await one('SELECT birthday FROM crm_contacts WHERE id=?', [id])).birthday.toISOString().slice(0, 10), '1982-04-04');
});

test('GHL shape: create and update take dateOfBirth, assignedTo, additionalEmails and additionalPhones; an owner of another workspace is refused', async () => {
  const a = await account(); const b = await account();
  const r = await ghl(a, { firstName: 'Gee', lastName: 'Aitch', email: 'gee@example.com', dateOfBirth: '1971-12-24', assignedTo: String(a.mate), additionalEmails: ['gee.2@example.com'], additionalPhones: ['859-555-0166'] });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const c = r.json().contact;
  assert.equal(c.dateOfBirth, '1971-12-24'); assert.equal(c.assignedTo, String(a.mate)); assert.deepEqual(c.additionalEmails, ['gee.2@example.com']); assert.deepEqual(c.additionalPhones, ['859-555-0166']);
  const put = await a.call('PUT', `/api/v1/ghl/contacts/${c.id}`, { dateOfBirth: '', assignedTo: null, additionalEmails: [] });
  assert.equal(put.statusCode, 200, put.body.slice(0, 300));
  assert.equal(put.json().contact.dateOfBirth, null); assert.equal(put.json().contact.assignedTo, null); assert.deepEqual(put.json().contact.additionalEmails, []);
  assert.deepEqual(put.json().contact.additionalPhones, ['859-555-0166'], 'a list not sent stays');
  const bad = await a.call('PUT', `/api/v1/ghl/contacts/${c.id}`, { assignedTo: String(b.mate) });
  assert.ok(bad.statusCode >= 400 && bad.statusCode < 500, bad.body.slice(0, 200));
  assert.equal((await one('SELECT owner_id FROM crm_contacts WHERE id=?', [c.id])).owner_id, null);
  const foreign = await b.call('PUT', `/api/v1/ghl/contacts/${c.id}`, { dateOfBirth: '1999-01-01' });
  assert.ok(foreign.statusCode >= 400, 'another workspace cannot change it');
});

test('MCP: the contact and tag reads are listed and read-only; owner-only writes have no MCP tool and are refused to a key', async () => {
  for (const n of ['crm_contacts', 'crm_tags']) { assert.ok(MCP_TOOLS.some((t) => t.name === n), `${n} is an MCP tool`); assert.equal(R14_TOOLS[n][3].readOnlyHint, true, n); }
  for (const n of ['crm_tag_create', 'crm_tag_update', 'crm_contacts_merge', 'crm_duplicate_reject']) assert.ok(!MCP_TOOLS.some((t) => t.name === n), `${n} is not offered`);
  const a = await account();
  const made = await tool(a, 'custom-fields', { run: true, action: 'create-tag', params: { tab: 'tags', tag: 'by-key' } });
  assert.equal(made.statusCode, 403, 'owner/admin in the app only, never a key');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_tags')).n, 0);
  await q("INSERT INTO crm_tags (workspace_id, project_id, tag, category, description) VALUES (?,?,?,?,?)", [a.user.workspace_id, a.project.id, 'storm-lead', 'Source', 'Came in after the storm']);
  const read = await mcp(a.H, 'crm_tags', {}); assert.equal(read.isError, false);
  const tag = read.body.extra.tags.find((t) => t.tag === 'storm-lead'); assert.deepEqual([tag.category, tag.description, tag.contacts], ['Source', 'Came in after the storm', 0]);
  assert.deepEqual((await mcp(a.H, 'crm_tags', { category: 'Campaign' })).body.extra.tags, []);
  for (const n of ['Mia One', 'Mia Two', 'Mia Three']) await ghl(a, { firstName: n.split(' ')[0], lastName: n.split(' ')[1], email: `${n.replace(' ', '.')}@example.com` });
  const list = await mcp(a.H, 'crm_contacts', { sort: 'name:asc', size: 25 });
  assert.deepEqual(list.body.extra.contacts.map((c) => c.name), ['Mia One', 'Mia Three', 'Mia Two']); assert.equal(list.body.extra.paging.size, 25);
  const ids = list.body.extra.contacts.map((c) => c.id);
  for (const [action, params] of [['merge', { keep_id: ids[0], merge_ids: String(ids[1]) }], ['reject-duplicate', { contact_id: ids[0], other_id: ids[1] }]]) {
    assert.equal((await tool(a, 'contacts', { run: true, action, params })).statusCode, 403, action);
  }
  assert.equal((await one('SELECT merged_into_id FROM crm_contacts WHERE id=?', [ids[1]])).merged_into_id, null);
});

test('MCP mapping: the reads press no button', () => {
  const r = toRestCall('crm_contacts', { sort: 'name:asc', size: 50, project: 3 });
  assert.deepEqual(r, { method: 'POST', path: '/api/v1/tools/crm/contacts', body: { project: 3, params: { sort: 'name:asc', size: 50 } } });
  const t = toRestCall('crm_tags', { category: 'Source' });
  assert.equal(t.path, '/api/v1/tools/crm/custom-fields'); assert.deepEqual(t.body.params, { tab: 'tags', category: 'Source' });
});

test('tenants (API and MCP): another workspace key cannot list, tag, merge, reject or describe this workspace\'s records', async () => {
  const a = await account(); const b = await account();
  const c1 = Number((await ghl(a, { firstName: 'Sec', lastName: 'One', email: 'sec1@example.com' })).json().contact.id);
  const c2 = Number((await ghl(a, { firstName: 'Sec', lastName: 'Two', email: 'sec2@example.com' })).json().contact.id);
  await q("INSERT INTO crm_tags (workspace_id, project_id, tag, category) VALUES (?,?,?,?)", [a.user.workspace_id, a.project.id, 'secret-tag', 'Private']);
  assert.doesNotMatch((await tool(b, 'contacts', {})).body, /Sec One|sec1@example\.com/);
  assert.doesNotMatch((await tool(b, 'custom-fields', { params: { tab: 'tags' } })).body, /secret-tag|Private/);
  assert.deepEqual((await mcp(b.H, 'crm_tags', {})).body.extra.tags, []);
  for (const [action, params] of [['save-extras', { contact_id: c1, extra_email: ['x@example.com'] }], ['update', { contact_id: c1, revision: 1, birthday: '1999-01-01' }]]) {
    const r = await tool(b, 'contacts', { run: true, action, params });
    assert.equal(r.statusCode, 404, `${action}: ${r.statusCode} ${r.body.slice(0, 120)}`);
  }
  for (const [action, params] of [['merge', { keep_id: c1, merge_ids: String(c2) }], ['reject-duplicate', { contact_id: c1, other_id: c2 }]]) {
    assert.ok([403, 404].includes((await tool(b, 'contacts', { run: true, action, params })).statusCode), action);
  }
  assert.equal((await tool(b, 'custom-fields', { run: true, action: 'update-tag', params: { tab: 'tags', tag: 'secret-tag', category: 'Hacked' } })).statusCode, 403);
  assert.equal((await one('SELECT merged_into_id FROM crm_contacts WHERE id=?', [c2])).merged_into_id, null);
  assert.equal((await one("SELECT category FROM crm_tags WHERE tag='secret-tag'")).category, 'Private');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_dup_rejects')).n, 0);
  // the picture endpoint answers a key only for its own workspace
  await tool(a, 'contacts', { run: true, action: 'save-extras', params: { contact_id: c1, photo_data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } });
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_contact_photos WHERE contact_id=?', [c1])).n, 1);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_contact_photos WHERE contact_id=? AND workspace_id<>?', [c1, a.user.workspace_id])).n, 0);
});
