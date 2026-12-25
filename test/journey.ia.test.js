import { grantTestApps } from './helpers.js';
// test/journey.ia.test.js: labels only (URLs unchanged); aka keeps the GoHighLevel names; Tools group; sending-off badge.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { findTool, findToolkit, allTools } from '../src/ia.js';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

// The DB check awaits before any test is declared: a top-level await after the first test() lets the runner finish
// (and --test-force-exit end the process) before the later test() is registered.
const ok = await dbAvailable();
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); const { buildApp } = await import('../src/app.js'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('renames keep slugs and URLs; aka carries the old name for Ctrl+K', () => {
  const want = { opportunities: ['Leads and quotes', 'Opportunities'], conversations: ['Messages', 'Conversations'], reputation: ['Reviews', 'Reputation'], attribution: ['Where leads come from', 'Attribution'], launchpad: ['Setup', 'Launchpad'] };
  for (const [slug, [title, aka]] of Object.entries(want)) {
    const t = findTool('crm', slug).tool;
    assert.equal(t.title, title); assert.match(t.aka, new RegExp(aka));
    assert.ok(allTools().some(x => x.path === `/crm/${slug}`), 'URL unchanged');
  }
});
test('phone tabs: Simple mode with sending off shows Today instead of an empty Inbox; Advanced keeps Inbox', async () => {
  const { mobileNav } = await import('../src/ui/mobile-nav.js');
  assert.deepEqual(mobileNav({ app: 'crm', uiMode: 'simple', sendOn: false }).tabs.map(t => [t.label, t.href]), [['Today', '/crm'], ['Contacts', '/crm/contacts'], ['Deals', '/crm/opportunities'], ['Tasks', '/crm/tasks']]);
  assert.equal(mobileNav({ app: 'crm', uiMode: 'simple', sendOn: false, currentPath: '/crm' }).tabs[0].current, true);
  assert.deepEqual(mobileNav({ app: 'crm', uiMode: 'simple', sendOn: true }).tabs.map(t => t.label), ['Contacts', 'Deals', 'Inbox', 'Tasks']);
  assert.deepEqual(mobileNav({ app: 'crm' }).tabs.map(t => t.label), ['Contacts', 'Deals', 'Inbox', 'Tasks'], 'Advanced (the default) unchanged');
});
test('Tools group holds Trigger Links, QR Codes, URL Redirects, Custom Fields, each in exactly one section', () => {
  const crm = findToolkit('crm');
  const tools = crm.sections.find(s => s.title === 'Tools');
  assert.deepEqual(tools.tools.map(t => t.slug), ['trigger-links', 'qr-codes', 'url-redirects', 'custom-fields']);
  for (const slug of ['trigger-links', 'qr-codes', 'url-redirects', 'custom-fields']) assert.equal(crm.sections.filter(s => s.tools.some(t => t.slug === slug)).length, 1, slug);
  for (const slug of ['conversations', 'campaigns', 'workflows']) assert.equal(findTool('crm', slug).tool.needsSend, true, slug);
});

test('Advanced tool column shows "sending off" on Messages, Campaigns, Workflows; Workflows page says what happens when on', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'i@example.com', password: 'longenough123', name: 'I', workspace: 'IA Co' } });
  const cookie = cookieFrom(res);
  const { q, one } = await import('../src/db.js');
  await q('UPDATE workspaces SET plan = "pro"'); await q("UPDATE users SET ui_mode='advanced'");
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  const page = await app.inject({ method: 'GET', url: `/crm/workflows?project=${p.id}`, headers: { cookie } });
  assert.equal(page.statusCode, 200);
  for (const t of ['Messages', 'Campaigns', 'Workflows']) assert.match(page.body, new RegExp(`>${t}</a>\\s*<span class="chip-sending-off">sending off</span>`));
  assert.match(page.body, /send-off-note"[^>]*>[^<]*When sending is turned on/);
  assert.match(page.body, /<summary><span>Tools<\/span>/);
});
