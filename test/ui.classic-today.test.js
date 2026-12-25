import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { todayPolicy, todayClock, todayCard } from '../src/ui/classic-today.js';

const apps = new Set(['crm', 'field', 'books', 'seo', 'concierge', 'pm']);
const grants = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view', 'books.view', 'properties.view'];

test('Classic Today limits counts and shortcuts by app, role, seat, scope and payment area', () => {
  const policy = (extra = [], ros = null) => todayPolicy(apps, new Set([...grants, ...extra]), ros, true);
  assert.ok(policy().invoices && policy().books && policy().newJob);
  assert.equal(policy(['pay.products']).invoices, false);
  assert.equal(policy(['jobs.assigned_only']).invoices, false);
  assert.equal(policy(['crm.assigned_only']).books, false);
  const seat = { access: { jobs: 'view', money: 'full', calls: 'hidden' }, role: { jobScope: 'own', costData: 'own' } };
  const scoped = policy([], seat);
  assert.ok(scoped.jobs && scoped.assigned);
  assert.ok(!scoped.tasks && !scoped.newJob && !scoped.invoices && !scoped.books && !scoped.seo);
  const off = todayPolicy(new Set(), new Set(grants), null, true);
  assert.ok(!off.jobs && !off.tasks && !off.invoices && !off.books);
  assert.equal(todayPolicy(apps, new Set(grants), null, false).newJob, false);
});

test('Today buckets use the workspace day across DST and fall back to UTC', () => {
  const date = new Date('2026-03-09T02:30:00Z');
  const local = todayClock(date, 'America/New_York');
  assert.equal(local.day, '2026-03-08');
  assert.equal(local.end - local.start, 23 * 3600000);
  assert.equal(todayClock(date, 'Invalid').day, '2026-03-09');
});

test('Today distinguishes empty from unavailable and keeps games and business tools reachable', async () => {
  const cards = [todayCard('tasks', 41, { n: '7', late: '2' }), todayCard('jobs', 41, { n: 0 }), todayCard('bank', 41, null)];
  assert.equal(cards[0].late, 2);
  assert.equal(cards[1].value, 0);
  assert.equal(cards[2].value, null);
  const html = await ejs.renderFile(new URL('../views/saas/overview.ejs', import.meta.url).pathname, {
    apps, project: { id: 41, name: '<Acme>' }, auth: { workspace: {} }, portfolio: [], jobs: [], actions: [], suggestions: [],
    today: { ...todayClock(new Date(), 'UTC'), cards, links: [] },
    trainingTools: [{ id: 'play-learn', route: '/games', name: 'Play', description: 'Train' }],
    ownerTools: [{ route: '/tools', name: 'Tools', description: 'Tools' }],
    tr: x => x, icon: () => '', asset: x => x
  });
  assert.match(html, /data-classic-today[\s\S]+data-training="overview"[\s\S]+data-owner-directory[\s\S]+id="overview-businesses"/);
  assert.match(html, /&lt;Acme&gt;/);
  assert.match(html, /crm\/tasks\?project=41&amp;mine=1/);
  assert.match(html, /No active jobs/);
  assert.match(html, /Count unavailable/);
});
