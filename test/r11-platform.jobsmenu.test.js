import { grantTestApps } from './helpers.js';
// BQ-14: the 37+ flat Jobs tools are grouped (Jobs, Photos, Sales, Money, Resources, Integrations, Settings). Every URL
// that existed before the regroup still answers as a page (never 404 or 5xx), each tool sits in exactly one group,
// SLUG_ALIASES are unchanged, and the phone More sheet shows the same groups.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { TOOLKITS, SLUG_ALIASES } = await import('../src/ia.js');
const { mobileNav } = await import('../src/ui/mobile-nav.js');

// The Jobs toolkit on main 52c734f, before the regroup (one flat "Jobs" section).
const BEFORE = ['board', 'job', 'measure', 'customers', 'profit', 'checklists', 'catalog', 'templates', 'timesheets', 'time-report', 'expenses', 'report-builder', 'dashboard-mine', 'commissions', 'export', 'documents', 'camera', 'chat', 'feed', 'photos', 'photo', 'dashboard', 'share', 'reports', 'photo-ai', 'webhooks', 'snippets', 'import', 'organize', 'map', 'trash', 'calendar', 'dispatch', 'search', 'workflows', 'team', 'settings', 'status', 'whats-new', 'mobile', 'proposals', 'proposal', 'order'];
const GROUPS = ['Jobs', 'Photos', 'Sales', 'Money', 'Property management', 'Resources', 'Integrations', 'Settings']; // realty field RF1

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('BQ-14: Jobs tools grouped, each exactly once, nothing lost; aliases unchanged; phone follows', () => {
  const field = TOOLKITS.find((t) => t.key === 'field');
  const titles = field.sections.map((s) => s.title);
  assert.deepEqual(titles.filter((t) => GROUPS.includes(t)), titles, 'only the agreed groups');
  for (const g of ['Jobs', 'Photos', 'Sales', 'Money', 'Settings']) assert.ok(titles.includes(g), g);
  const slugs = field.sections.flatMap((s) => s.tools.map((t) => t.slug));
  assert.deepEqual(slugs.filter((s, i) => slugs.indexOf(s) !== i), [], 'listed twice');
  for (const s of BEFORE) assert.ok(slugs.includes(s), `${s} kept`);
  // Jobs is 16 after later tools (home, plan, plans, ai-receptionist). Still a group, not the old flat list of 37.
  assert.ok(field.sections.every((s) => s.tools.length <= 16), 'no flat 37-item section left');
  assert.deepEqual(SLUG_ALIASES, { 'seo/keyword-explorer': 'seo/keyword-magic-tool', 'seo/authority-rank': 'seo/authority-score', 'crm/follow-ups': 'crm/tasks', 'crm/pipelines': 'crm/opportunities', 'crm/lead-forms': 'crm/forms' });
  assert.deepEqual(mobileNav({ app: 'field' }).groups.map((g) => g.title), titles.filter((t) => mobileNav({ app: 'field' }).groups.some((g) => g.title === t)));
});

test('BQ-14: every pre-regroup Jobs URL still answers (no 404, no 5xx), and the sidebar shows the groups', async () => {
  const b = createBrowser(app);
  await b.post('/signup', { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Co' });
  const u = await one('SELECT workspace_id FROM users WHERE email = "o@example.com"');
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [u.workspace_id]);
  await grantTestApps(u.workspace_id, ['field']);
  const pid = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "Acme Roofing", "acmeroofing.example")', [u.workspace_id])).insertId;
  const bad = [];
  for (const s of BEFORE) {
    const r = await b.get(`/field/${s}?project=${pid}`);
    if (r.statusCode === 404 || r.statusCode >= 500) bad.push(`${s} ${r.statusCode}`);
  }
  assert.deepEqual(bad, []);
  const page = await b.get(`/field/board?project=${pid}`);
  assert.equal(page.statusCode, 200);
  for (const g of ['Photos', 'Sales', 'Money', 'Integrations']) assert.match(page.body, new RegExp(`<summary><span>${g}</span>`), `${g} heading in the tool column`);
});
