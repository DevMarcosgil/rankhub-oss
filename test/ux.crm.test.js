// UX reskin step 4 (docs/ux/UX-DESIGN-GUIDE.md sections 3, 4 and 6): GHL / Semrush names with the old URLs kept,
// the opportunities toolbar (pipeline selector + count pill, search, board/list toggle), stage headers with count +
// $ total, the three-pane Conversations inbox with underlined tabs and the "All Caught Up!" empty state.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { findTool, allTools, canonicalKey, SLUG_ALIASES } = await import('../src/ia.js');
const { getTool } = await import('../src/tools/registry.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, b, must, read };
}

test('names: Keyword Magic Tool, Authority Score, Tasks, Forms, Opportunities; old keys resolve everywhere', () => {
  assert.equal(findTool('seo', 'keyword-magic-tool').tool.title, 'Keyword Magic Tool');
  assert.equal(findTool('seo', 'authority-score').tool.title, 'Authority Score');
  assert.equal(findTool('crm', 'tasks').tool.title, 'Tasks');
  assert.equal(findTool('crm', 'forms').tool.title, 'Forms');
  assert.equal(findTool('crm', 'forms').section.title, 'Sites');
  assert.equal(findTool('crm', 'opportunities').tool.title, 'Leads and quotes');
  const paths = allTools().map((t) => t.path);
  for (const [oldKey, newKey] of Object.entries(SLUG_ALIASES)) {
    assert.ok(!paths.includes(`/${oldKey}`), `${oldKey} is no longer listed`);
    assert.ok(paths.includes(`/${newKey}`), `${newKey} is listed`);
    const [tk, slug] = oldKey.split('/');
    assert.equal(findTool(tk, slug).tool.slug, newKey.split('/')[1], `${oldKey} still finds its tool`);
    assert.ok(getTool(oldKey) && getTool(oldKey) === getTool(newKey), `${oldKey} handler is the ${newKey} handler`);
  }
  assert.equal(canonicalKey('seo/domain-overview'), 'seo/domain-overview');
});

test('old URLs: a browser GET gets a 301 to the new URL with its query; JSON and POST keep working on the old URL', async () => {
  const a = await tenant('alias@example.com');
  for (const [oldKey, newKey] of Object.entries(SLUG_ALIASES)) {
    const r = await a.b.get(`/${oldKey}?project=${a.projectId}&tab=x`);
    assert.equal(r.statusCode, 301, oldKey);
    assert.equal(r.headers.location, `/${newKey}?project=${a.projectId}&tab=x`);
    const n = await a.b.get(`/${newKey}?project=${a.projectId}`);
    assert.equal(n.statusCode, 200, `${newKey}: ${n.body.slice(0, 200)}`);
  }
  // A redirect never leaves the site, whatever the query says.
  const evil = await a.b.get('/crm/follow-ups?next=https://evil.example/');
  assert.match(evil.headers.location, /^\/crm\/tasks\?/);
  // API-style clients on the old slug: JSON read and POST action both still answer there.
  const old = await a.read('pipelines');
  assert.ok(Array.isArray(old.extra.stages) && old.extra.stages.length > 0);
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner' });
  const task = await a.must('follow-ups', { action: 'create', contact_id: contact.id, title: 'Call Pat back' });
  assert.ok(task);
  assert.ok((await a.read('tasks')).extra.tasks.some((t) => t.title === 'Call Pat back'));
});

test('opportunities: toolbar with pipeline selector + count pill, board/list toggle, stage headers with count and $ total', async () => {
  const a = await tenant('board@example.com');
  const view = await a.read('opportunities');
  const stage = view.extra.stages[0];
  const contact = await a.must('contacts', { action: 'create', name: 'Dana' });
  await a.must('opportunities', { action: 'create-deal', title: 'Roof replacement', contact_id: contact.id, stage_id: stage.id, amount_cents: 1250000 });
  const html = (await a.b.get(`/crm/opportunities?project=${a.projectId}`)).body;
  assert.match(html, /<div class="crm-toolbar">/);
  assert.match(html, /<select id="pipeline-select" name="pipeline_id"/);
  assert.match(html, /<span class="count-pill">1 opportunity<\/span>/);
  assert.match(html, /placeholder="Search opportunities"/);
  assert.match(html, /<nav class="view-toggle" aria-label="View">/);
  assert.match(html, /<a class="active" href="\/crm\/opportunities\?[^"]*" title="Board view"/);
  assert.match(html, new RegExp(`<strong>${stage.name}</strong><span class="kanban-meta"><span>1 opportunity</span><span class="kanban-total mono">\\$12,500\\.00</span></span>`));
  // GHL header: title and sub-tabs in one row, primary action at right; no project tag (the switcher shows it).
  assert.match(html, /<header class="crm-head">\s*<div class="crm-head-row">\s*<h1>Leads and quotes<\/h1>/);
  assert.match(html, />Pipelines<\/a>/);
  assert.match(html, /class="btn" href="[^"]*add=1[^"]*">\+ Add opportunity<\/a>/);
  assert.doesNotMatch(html, /class="project-tag"/);
  const list = (await a.b.get(`/crm/opportunities?project=${a.projectId}&view=list`)).body;
  assert.match(list, /<h3>Opportunities: <span class="count mono">1<\/span><\/h3>/);
  assert.match(list, /<td><a class="deal-link" href="[^"]*">Roof replacement<\/a>[\s\S]*?<\/td><td>Dana<\/td>/); // the title opens the deal page; contact stays the next cell
  assert.doesNotMatch(list, /<div class="kanban">/);
  assert.match(list, /<a class="active" href="[^"]*view=list" title="List view"/);
});

test('conversations: three panes, underlined inbox tabs, All Caught Up! when nothing is unread', async () => {
  const a = await tenant('inbox@example.com');
  const html = (await a.b.get(`/crm/conversations?project=${a.projectId}&filter=unread`)).body;
  assert.match(html, /<div class="inbox">/);
  assert.match(html, /<aside class="inbox-list"/);
  assert.match(html, /<section class="inbox-thread"/);
  assert.match(html, /<aside class="inbox-contact"/);
  assert.match(html, /<nav class="inbox-tabs" aria-label="Inbox filters"><a class="active" href="[^"]*filter=unread[^"]*">Unread<\/a>/);
  for (const t of ['All', 'Recent', 'Starred']) assert.match(html, new RegExp(`>${t}</a>`));
  assert.match(html, /All Caught Up!/);
});

test('shell: the CRM column lists the GHL apps in GHL order with the new names; palette keeps the old names searchable', async () => {
  const a = await tenant('menu@example.com');
  const html = (await a.b.get(`/crm/contacts?project=${a.projectId}`)).body;
  const col = html.slice(html.indexOf('<div class="toolcol" id="classic-sidebar">'), html.indexOf('</aside>'));
  const order = [...col.matchAll(/<summary><span>([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(order, ['Setup', 'Dashboard', 'Messages', 'Calendars', 'Contacts', 'Leads and quotes', 'Payments', 'Marketing', 'Automation', 'AI Employee', 'Sites', 'Reviews', 'Memberships', 'Phone', 'Reporting', 'Tools']);
  assert.match(col, /href="\/crm\/tasks">Tasks<\/a>/);
  assert.match(col, /href="\/crm\/forms">Forms<\/a>/);
  assert.match(col, /href="\/crm\/opportunities">Leads and quotes<\/a>/);
  const pal = JSON.parse(html.match(/<script type="application\/json" id="rh-palette">([\s\S]*?)<\/script>/)[1]);
  assert.ok(pal.some((x) => x.h === '/seo/keyword-magic-tool' && x.k === 'Keyword Explorer'));
  assert.ok(pal.some((x) => x.h === '/seo/authority-score' && x.k === 'Authority Rank'));
  assert.ok(pal.some((x) => x.h === '/crm/opportunities' && /Opportunities/.test(x.k)));
});
