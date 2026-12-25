// Grow Classic parity — Launch Studio (/grow/launch): the Classic twin of /ros/grow/launch.
// Registration + IA, the ROS gate mirrored in the handler (direct owner + seo app, before any
// service call), and the Classic view rendering the full studio workflow (study, brief, brand
// kit, per-page preview, approval gate, capture attach/detach, site.zip export, save-as-site)
// from a fake view model. The service layer itself (launch-studio.js) needs a DB and is
// covered by the ROS launch tests; here the gate answers before any DB call is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://invalid:invalid@127.0.0.1:1/none';
process.env.NODE_ENV = 'test';

const { TOOLKITS } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

const ownerAuth = { kind: 'session', user: { id: 1, role: 'owner' }, workspace: { id: 1 } };
const ctxFor = ({ auth = ownerAuth, apps = new Set(['seo', 'crm']), project = { id: 7, name: 'Blue Oak' }, query = {}, method = 'GET' } = {}) => ({
  req: { method, query, auth, apps, server: null },
  user: auth.user, workspace: { id: 1, plan: 'internal' }, plan: {},
  project, projects: [project].filter(Boolean), input: {}, log: { error() {} },
});

// ------------------------------------------------------------- registration + IA
test('ia: the grow toolkit carries the launch tool', () => {
  const tk = TOOLKITS.find((t) => t.key === 'grow');
  assert.ok(tk, 'grow toolkit present');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  assert.ok(slugs.includes('launch'), 'launch tool in the grow toolkit');
});

test('registration: getTool(grow/launch) is registered', () => {
  assert.ok(getTool('grow/launch'), 'grow/launch handler registered');
});

// ------------------------------------------------------------- gate (mirrors canLaunch in launch-routes.js)
test('gate: no project answers the honest empty state', async () => {
  const vm = await getTool('grow/launch').handler(ctxFor({ project: null }));
  assert.equal(vm.state, 'empty');
});

test('gate: a non-owner session is refused 403 before any service call', async () => {
  const auth = { kind: 'session', user: { id: 2, role: 'admin' }, workspace: { id: 1 } };
  const vm = await getTool('grow/launch').handler(ctxFor({ auth }));
  assert.equal(vm.statusCode, 403);
  assert.equal(vm.state, 'error');
});

test('gate: an API-key auth is refused 403 (directOwner only)', async () => {
  const auth = { kind: 'apikey', user: { id: 1, role: 'owner' }, workspace: { id: 1 } };
  const vm = await getTool('grow/launch').handler(ctxFor({ auth }));
  assert.equal(vm.statusCode, 403);
});

test('gate: without the seo app the studio is refused 403', async () => {
  const vm = await getTool('grow/launch').handler(ctxFor({ apps: new Set(['crm']) }));
  assert.equal(vm.statusCode, 403);
});

// ------------------------------------------------------------- view
const brief = {
  name: 'Blue Oak', idea: 'We restore hardwood furniture at your home.', area: 'Dover, Delaware',
  audience: 'Homeowners', promise: 'Fixed in your home, no hauling.', headline: 'Table repair in Dover, Delaware',
  about: 'A small shop story.', contact: 'Ask about table repair.', email: 'hi@blueoak.example', phone: '',
  primary: '#036859', title: 'Table repair in Dover, Delaware | Blue Oak', description: 'Blue Oak offers table repair in Dover, Delaware.',
  services: ['Table repair', 'Chair repair'],
  competitors: [{ domain: 'rival.example', source: 'https://rival.example/services', observation: 'Lists prices up front.' }],
};
const fakeView = {
  project: { id: 7, name: 'Blue Oak', domain: 'blueoak.example' },
  brief, revision: 3, approved: true, siteId: null,
  history: [
    { revision: 3, origin: 'save', created_at: '2026-12-19T00:00:00Z', approved_at: '2026-12-19T01:00:00Z' },
    { revision: 2, origin: 'build', created_at: '2026-12-18T00:00:00Z', approved_at: null },
  ],
  watched: ['rival.example'],
  site: { title: brief.title, description: brief.description, headline: brief.headline },
  suggestions: { title: brief.title, description: brief.description, headline: brief.headline },
  queries: [{ term: 'Table repair Dover, Delaware', intent: 'Local providers', page: 'Services', tracked: [], evidence: null }],
  market: { researched: 0, total: 1, withVolume: 0, action: 'Check “Table repair Dover, Delaware”.', basis: 'Owner-recorded observations.' },
  checks: [{ label: 'Name the customer you want to reach', done: true }, { label: 'Write a short company story', done: true }],
  capture: { linked: true, forms: [{ id: 5, title: 'Service request', stage: 'New' }], draft: null, form: { title: 'Service request', stage: 'New' }, stats: { contacts: 2, deals: 1, won: 0 }, url: 'https://app.example/f/abc' },
  preview: '/ros/grow/launch/preview?project=7',
  handoff: { reads: [{ name: 'business_launch', arguments: { project: 7 } }], proposal: null },
};
const viewBase = { project: { id: 7 }, query: {}, asset: (s) => s, tool: { title: 'Launch Studio', slug: 'launch', inputs: [] }, toolPath: () => '/grow/launch', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
const fakeVm = { state: 'ok', extra: { view: fakeView, kit: { logo: '<svg></svg>', primary: '#036859', ink: '#fff', initials: 'BO' }, host: '', mcpUrl: 'https://app.example/mcp', crm: true, error: '', saved: false, today: '2026-12-20', zipUrl: '/ros/grow/launch/site.zip?project=7' } };

test('view: the full studio workflow renders', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-launch.ejs'), { ...viewBase, vm: fakeVm }, { views: [path.resolve('views')] });
  // brief + build/save
  assert.match(html, /name="action" value="build"/, 'build the launch kit');
  assert.match(html, /name="action" value="save"/, 'save the brief');
  assert.match(html, /Blue Oak/, 'brief name');
  assert.match(html, /name="domain0"/, 'competitor notebook');
  // brand kit + search preview + optimize
  assert.match(html, /Brand kit/, 'brand kit section');
  assert.match(html, /name="action" value="optimize"/, 'apply suggested copy');
  // market research study
  assert.match(html, /Study your market/, 'research study section');
  assert.match(html, /Table repair Dover, Delaware/, 'study phrase');
  assert.match(html, /name="action" value="research"/, 'record a finding');
  // capture: stats, attach + detach
  assert.match(html, /name="action" value="attach"/, 'attach a form');
  assert.match(html, /name="action" value="detach"/, 'detach the form');
  assert.match(html, /unique contact/, 'capture stats');
  // per-page preview links (the ROS preview route)
  for (const page of ['home', 'services', 'about', 'contact']) assert.match(html, new RegExp(`page=${page}`), `preview link for ${page}`);
  // approval done -> zip export + save-as-site
  assert.match(html, /site\.zip\?project=7/, 'website ZIP download');
  assert.match(html, /name="action" value="site"/, 'save as site into CRM');
  assert.match(html, /\/crm\/sites/, 'finished sites land on /crm/sites');
  // version history restore
  assert.match(html, /name="action" value="restore"/, 'restore an older version');
});

test('view: before approval the approve gate renders and no ZIP is offered', async () => {
  const vm = structuredClone(fakeVm);
  vm.extra.view = { ...fakeView, approved: false };
  const html = await ejs.renderFile(path.resolve('views/tools/grow-launch.ejs'), { ...viewBase, vm }, { views: [path.resolve('views')] });
  assert.match(html, /name="action" value="approve"/, 'approve form');
  assert.match(html, /name="reviewed"/, 'reviewed checkbox gate');
  assert.doesNotMatch(html, /site\.zip/, 'no ZIP before approval');
});

test('view: with no brief yet only the brief form and the MCP panel render', async () => {
  const vm = structuredClone(fakeVm);
  vm.extra.view = { ...fakeView, brief: null, site: null, revision: 0, approved: false, history: [], capture: { linked: false, forms: [] } };
  vm.extra.kit = null;
  const html = await ejs.renderFile(path.resolve('views/tools/grow-launch.ejs'), { ...viewBase, vm }, { views: [path.resolve('views')] });
  assert.match(html, /name="action" value="build"/, 'build the launch kit');
  assert.match(html, /Connect through MCP/, 'MCP panel');
  assert.doesNotMatch(html, /Study your market/, 'no study before a brief');
});
