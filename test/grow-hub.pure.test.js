// Grow Classic parity (2026-12-20): the `grow` toolkit is in the IA with all 22 tools,
// the hub handler is registered, and the hub view renders the three ROS Grow sections
// with links to the Classic twins. Fails on any tree without the grow toolkit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';


process.env.DATABASE_URL = 'mysql://root:root@127.0.0.1:3306/rankhub_test';
process.env.NODE_ENV = 'test';

const { TOOLKITS, findToolkit, findTool } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

const EXPECTED = ['hub', 'launch', 'journey', 'licenses', 'report', 'website-health', 'market', 'market-review', 'territories', 'benchmark', 'companies', 'strategy', 'campaigns', 'resources', 'fleet', 'fence', 'stock', 'scorecard', 'production', 'hiring', 'board', 'learn'];

test('grow toolkit registered with all 22 tools', () => {
  const tk = findToolkit('grow');
  assert.ok(tk, 'grow toolkit missing from IA');
  for (const slug of EXPECTED) assert.ok(findTool('grow', slug), `grow/${slug} missing from IA`);
  assert.equal(TOOLKITS.filter((t) => t.key === 'grow').length, 1);
});

test('hub handler registered and returns the three sections', async () => {
  const entry = getTool('grow/hub');
  assert.ok(entry, 'grow/hub handler not registered');
  const vm = await entry.handler({ req: { query: {}, method: 'GET' }, user: { id: 1, role: 'owner' }, workspace: { id: 1 }, project: { id: 2 }, projects: [{ id: 2 }], input: {} });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.view, 'grow-hub');
  assert.deepEqual(vm.extra.sections.map((s) => s.title), ['Business setup', 'Search and leads', 'Team and finances']);
  const hrefs = vm.extra.sections.flatMap((s) => s.cards.map((c) => c.href));
  for (const slug of ['journey', 'launch', 'territories', 'stock']) assert.ok(hrefs.some((h) => h.startsWith(`/grow/${slug}?project=2`)), `hub missing /grow/${slug}`);
});

test('hub without a project is an honest empty state', async () => {
  const vm = await getTool('grow/hub').handler({ req: { query: {}, method: 'GET' }, user: { id: 1 }, workspace: { id: 1 }, project: null, projects: [], input: {} });
  assert.equal(vm.state, 'empty');
});

test('hub view renders sections and links', async () => {
  const viewBase = { project: { id: 2 }, query: {}, asset: (s) => s, tool: { title: 'Grow Hub', slug: 'hub', inputs: [] }, toolPath: () => '/grow/hub', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
  const html = await ejs.renderFile(path.resolve('views/tools/grow-hub.ejs'), {
    ...viewBase,
    vm: { state: 'ok', extra: { sections: [{ title: 'Business setup', cards: [{ href: '/grow/journey?project=2', title: 'Business Journey', note: 'n' }] }] } },
  }, { views: [path.resolve('views')] });
  assert.match(html, /Business setup/);
  assert.match(html, /\/grow\/journey\?project=2/);
});
