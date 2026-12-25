import { grantTestApps } from './helpers.js';
// test/crm.email-w23.api.test.js — W2.3 through the API and MCP: email campaigns (create, prepare, schedule), email templates and snippets (read), campaign statistics,
// the confirm rule on every new MCP write, and tenant isolation on every new read and write. Needs MariaDB. Names and figures are fixtures. Nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { R14_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const out = await import('../src/crm/email-out.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { out.setTransport(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); out.setTransport(async () => ({ sent: true, response: '250 ok FAKE' }), { configured: true }); });

let seq = 0;
async function account(scopes = ['read', 'run', 'write', 'publish']) {
  seq += 1;
  const email = `email-api${seq}@example.com`;
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: `Eli ${seq}`, workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['crm']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, payload });
  return { H, call, user, project, browser };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: r.isError, body: JSON.parse(r.content[0].text) };
}
const tool = (a, page, body) => a.call('POST', `/api/v1/tools/crm/${page}`, { project: a.project.id, ...body });

test('MCP maps: the new tools exist, reads press no button, writes need confirm=true and press the page button with it', () => {
  const reads = { email_campaigns: 'crm/campaigns', crm_email_templates: 'crm/campaigns', crm_snippets: 'crm/conversations', email_campaign_stats: 'crm/email-stats', email_sender_settings: 'crm/email-trust', email_system_emails: 'crm/email-system', email_reputation: 'crm/email-reputation' };
  for (const [name, page] of Object.entries(reads)) {
    assert.ok(R14_TOOLS[name], name); assert.equal(R14_TOOLS[name][3].readOnlyHint, true, `${name} is a read`);
    assert.equal(toRestCall(name, { project: 2 }).path, `/api/v1/tools/${page}`);
  }
  assert.deepEqual(toRestCall('crm_email_templates', { project: 2, category: 'Newsletter' }).body, { project: 2, params: { tab: 'templates', category: 'Newsletter' } });
  assert.deepEqual(toRestCall('crm_snippets', { project: 2, snippet_search: 'leak' }).body, { project: 2, params: { tab: 'snippets', snippet_search: 'leak' } });
  const writes = { email_campaign_save: ['crm/campaigns', 'save-campaign', { name: 'N', subject: 'S' }], email_campaign_snapshot: ['crm/campaigns', 'snapshot', { campaign_id: 3 }], email_campaign_schedule: ['crm/campaigns', 'schedule-campaign', { campaign_id: 3, mode: 'now' }],
    email_campaign_tag: ['crm/email-stats', 'tag-from-stats', { campaign_id: 3, metric: 'opened', tag: 'x' }], email_campaign_autotag: ['crm/email-stats', 'save-tagging', { campaign_id: 3 }],
    email_blocked_domain_add: ['crm/email-trust', 'add-blocked', { domain: 'a.example' }], email_blocked_domain_remove: ['crm/email-trust', 'remove-blocked', { domain: 'a.example' }], email_sender_verify: ['crm/email-trust', 'request-verification', { address: 'a@example.com' }],
    email_topic_save: ['crm/email-trust', 'save-topic', { name: 'Offers' }], email_system_email_save: ['crm/email-system', 'save-system-email', { key: 'password_reset', subject: 's', body: 'b {{link}}' }] };
  for (const [name, [page, action, args]] of Object.entries(writes)) {
    assert.equal(R14_TOOLS[name][3].readOnlyHint, false, `${name} is a write`);
    for (const confirm of [undefined, false, 'true', 1]) assert.equal(toRestCall(name, { project: 2, ...args, confirm }).local.isError, true, `${name} refuses confirm=${String(confirm)}`);
    const call = toRestCall(name, { project: 2, ...args, confirm: true });
    assert.equal(call.path, `/api/v1/tools/${page}`); assert.equal(call.body.action, action); assert.equal(call.body.run, true);
  }
  assert.equal(toRestCall('email_campaign_schedule', { project: 2, campaign_id: 3, mode: 'now', confirm: true }).body.params.confirm, '1', 'the page\'s own send confirmation is passed along');
});

test('campaigns, templates and snippets are readable and writable by API and MCP; another account sees and changes none of it; nothing is sent', async () => {
  const a = await account(); const b = await account();
  // a template and a snippet, made through the page buttons by REST
  const pj = `format=json&project=${a.project.id}`;
  const tpl = await a.browser.post(`/crm/campaigns?${pj}`, { action: 'save-email-template', name: 'Fall newsletter', subject: 'Gutters', category: 'Newsletter' });
  assert.equal(tpl.statusCode, 200, tpl.body.slice(0, 300));
  const snip = await a.browser.post(`/crm/conversations?${pj}`, { action: 'save-template', name: 'Leak reply', channel: 'email', subject: 'Your leak', body: 'We can fix your leak' });
  assert.equal(snip.statusCode, 200, snip.body.slice(0, 300));
  const templates = await mcp(a.H, 'crm_email_templates', { project: Number(a.project.id) });
  assert.ok(!templates.isError); assert.deepEqual(templates.body.extra.templates.map((x) => x.name), ['Fall newsletter']);
  const snippets = await mcp(a.H, 'crm_snippets', { project: Number(a.project.id) });
  assert.deepEqual(snippets.body.extra.templates.map((x) => x.name), ['Leak reply']);
  assert.equal((await mcp(b.H, 'crm_email_templates', { project: Number(b.project.id) })).body.extra.templates.length, 0, 'another account sees no templates');
  assert.equal((await mcp(b.H, 'crm_snippets', { project: Number(b.project.id) })).body.extra.templates.length, 0, 'or snippets');
  // a campaign: create (draft only), read, prepare drafts; schedule is held while the outbound switch is off
  const noConfirm = await mcp(a.H, 'email_campaign_save', { project: Number(a.project.id), name: 'Fall', subject: 'Gutters' });
  assert.equal(noConfirm.isError, true); assert.match(JSON.stringify(noConfirm.body), /confirm_required/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_campaigns WHERE workspace_id=?', [a.user.workspace_id])).n), 0, 'nothing was made without confirm');
  const made = await mcp(a.H, 'email_campaign_save', { project: Number(a.project.id), name: 'Fall', subject: 'Gutters', blocks: [{ type: 'heading', text: 'Hello', level: 1 }, { type: 'button', label: 'Book', url: 'https://example.com/book' }], confirm: true });
  assert.ok(!made.isError, JSON.stringify(made.body).slice(0, 300));
  const id = Number((await one('SELECT id FROM crm_campaigns WHERE workspace_id=?', [a.user.workspace_id])).id);
  const list = await mcp(a.H, 'email_campaigns', { project: Number(a.project.id) });
  assert.deepEqual(list.body.extra.campaigns.map((c) => c.name), ['Fall']);
  const preview = await mcp(a.H, 'email_campaigns', { project: Number(a.project.id), preview: id });
  assert.ok(JSON.stringify(preview.body.extra).includes('Book'), 'the blocks come back');
  assert.equal((await mcp(b.H, 'email_campaigns', { project: Number(b.project.id) })).body.extra.campaigns.length, 0);
  const foreign = await mcp(b.H, 'email_campaigns', { project: Number(b.project.id), preview: id });
  assert.doesNotMatch(JSON.stringify(foreign.body), /Gutters|Book/, 'another account cannot preview my campaign');
  const steal = await mcp(b.H, 'email_campaign_snapshot', { project: Number(b.project.id), campaign_id: id, confirm: true });
  assert.equal(steal.isError, true, 'another account cannot prepare my campaign');
  const sched = await mcp(a.H, 'email_campaign_schedule', { project: Number(a.project.id), campaign_id: id, mode: 'now', confirm: true });
  assert.equal(sched.isError, true, 'refused: the campaign is not prepared, and the outbound switch is off');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND status IN ('sending','sent')", [a.user.workspace_id])).n), 0, 'nothing was sent');
  // statistics, tags, blocked domains over MCP
  const stats = await mcp(a.H, 'email_campaign_stats', { project: Number(a.project.id), campaign: id, tab: 'links' });
  assert.ok(!stats.isError); assert.deepEqual(stats.body.extra.links.links, []);
  const noStats = await mcp(b.H, 'email_campaign_stats', { project: Number(b.project.id), campaign: id });
  assert.equal(noStats.body.extra.report, undefined, 'another account gets no report for my campaign id');
  const blocked = await mcp(a.H, 'email_blocked_domain_add', { project: Number(a.project.id), domain: 'bad.example', reason: 'test', confirm: true });
  assert.ok(!blocked.isError);
  assert.deepEqual((await mcp(a.H, 'email_sender_settings', { project: Number(a.project.id) })).body.extra.blocked.map((x) => x.domain), ['bad.example']);
  assert.equal((await mcp(b.H, 'email_sender_settings', { project: Number(b.project.id) })).body.extra.blocked.length, 0);
  const wording = await mcp(a.H, 'email_system_email_save', { project: Number(a.project.id), key: 'password_reset', subject: 'Reset', body: 'No link in this wording at all.', confirm: true });
  assert.equal(wording.isError, true, 'the link cannot be removed through the API either');
  assert.equal((await mcp(a.H, 'email_reputation', { project: Number(a.project.id) })).body.extra.rep.level, 'ok');
});

test('a read-only key cannot press any new button; only scopes with write reach them', async () => {
  const a = await account(); const ro = await account(['read']);
  const r = await ro.call('POST', '/api/v1/tools/crm/email-trust', { project: ro.project.id, run: true, action: 'add-blocked', params: { domain: 'bad.example' } });
  assert.ok(r.statusCode >= 400, r.body.slice(0, 200));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_blocked_domains')).n), 0);
  const read = await ro.call('POST', '/api/v1/tools/crm/email-trust', { project: ro.project.id, params: { tab: 'blocked' } });
  assert.equal(read.statusCode, 200);
  const ok1 = await tool(a, 'email-trust', { run: true, action: 'add-blocked', params: { domain: 'bad.example' } });
  assert.equal(ok1.statusCode, 200, ok1.body.slice(0, 200));
});
