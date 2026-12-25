// Grow Classic parity (2026-12-20) — Territory Board / Market Benchmark / Company Profiles:
// the three handlers are registered over the same ROS service modules, the owner gate
// answers before any database read, and the Classic views render the board, the
// benchmark form and the company profile from a view model. Fails without grow-territory.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://root:root@127.0.0.1:3306/rankhub_test';
process.env.NODE_ENV = 'test';

const { findTool } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

const ownerAuth = { kind: 'session', user: { id: 1, role: 'owner' }, workspace: { id: 1 } };
const memberAuth = { kind: 'session', user: { id: 2, role: 'member' }, workspace: { id: 1 } };
const ctxFor = (auth, project = { id: 2 }) => ({ req: { query: {}, method: 'GET', auth }, user: auth.user, workspace: { id: 1 }, project, projects: [project], input: {} });

test('all three handlers registered in the grow toolkit', () => {
  for (const slug of ['territories', 'benchmark', 'companies']) {
    assert.ok(findTool('grow', slug), `grow/${slug} missing from IA`);
    assert.ok(getTool(`grow/${slug}`), `grow/${slug} handler not registered`);
  }
});

test('owner gate answers before any read: member gets 403, no project gets empty', async () => {
  for (const slug of ['territories', 'benchmark', 'companies']) {
    const member = await getTool(`grow/${slug}`).handler(ctxFor(memberAuth));
    assert.equal(member.statusCode, 403, `${slug} should 403 a non-owner`);
    const none = await getTool(`grow/${slug}`).handler(ctxFor(ownerAuth, null));
    assert.equal(none.state, 'empty', `${slug} should be an honest empty state without a project`);
  }
});

const viewBase = { project: { id: 2 }, query: {}, asset: (s) => s, toolPath: () => '/grow/territories', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };

test('territories view renders areas, movement and the play-a-turn forms', async () => {
  const vm = { state: 'ok', extra: { mode: 'services', projectId: 2, saved: false, season: null, campaigns: { campaigns: [] }, movements: { companies: [], limited: false },
    data: { project: { id: 2, name: 'CRR' }, month: '2026-12', currentMonth: '2026-12', term: '', resourcesEnabled: false, suggestions: [], archived: [], movement: { summary: { matched: 3, taken: 1, lost: 0, defended: 2, newPoints: 1 } },
      areas: [{ id: 5, name: 'Richmond', lat: 37.5, lon: -83.7, radiusKm: 8, tier: 'lead', measurements: 12, first: 4, top3: 7, movement: { delta: 2.5 }, services: [{ name: 'Roof repair', points: 6, first: 4, won: true }], leads: 1, jobs: 2, rivals: [], roster: [], turns: [], campaign: null, next: ['Study the leading listing', 'body', '/local/map-rank'] }] } } };
  const html = await ejs.renderFile(path.resolve('views/tools/grow-territories.ejs'), { ...viewBase, tool: { title: 'Territory Board', slug: 'territories', inputs: [] }, vm }, { views: [path.resolve('views')] });
  assert.match(html, /Territory board/);
  assert.match(html, /Richmond/);
  assert.match(html, /Movement this month/);
  assert.match(html, /Start experiment/);
  assert.match(html, /Claim territory/);
});

test('benchmark view renders the licensed form', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-benchmark.ejs'), { ...viewBase, tool: { title: 'Market Benchmark', slug: 'benchmark', inputs: [] }, vm: { state: 'ok', extra: { report: null, rows: [], projectId: 2 } } }, { views: [path.resolve('views')] });
  assert.match(html, /Market Benchmark/);
  assert.match(html, /licensed/);
  assert.match(html, /Run benchmark/);
});

test('companies view renders a profile with evidence and add forms', async () => {
  const vm = { state: 'ok', extra: { projectId: 2, today: '2026-12-20', saved: false, error: '', preview: null, permitCaveat: 'caveat', cities: ['Lexington, KY'], metrics: {}, channels: {}, departments: [], cityCenters: {}, trades: [],
    categories: { identity: 'Legal identity and status', team: 'Public leadership' },
    data: { domain: 'rival.example', month: '2026-12', peer: null, choices: ['rival.example'], coverage: 1, roles: [], batches: [], facts: [{ kind: 'identity', observedOn: '2026-12-01', label: 'Legal name', value: 'Rival LLC', manual: true, id: 9, stale: false }] } } };
  const html = await ejs.renderFile(path.resolve('views/tools/grow-companies.ejs'), { ...viewBase, tool: { title: 'Company Profiles', slug: 'companies', inputs: [] }, vm }, { views: [path.resolve('views')] });
  assert.match(html, /Company Profiles/);
  assert.match(html, /rival\.example/);
  assert.match(html, /Rival LLC/);
  assert.match(html, /Add observation/);
  assert.match(html, /Permit lookup/);
});
