process.env.GOTO_RESOLVE = 'on'; // goto lookups are opt-in (default off, PENDING-MARCOS #31); these tests use a fake fetch
// D-473, NAP checker: Google wraps directory results in google.com/goto links. A check must save the listing's real
// page (resolved from the goto link), and Verify pages must never fetch a goto link or a bare site root as if it were the
// listing. Fake DataForSEO, fake Google, fake page fetch: no network, no spend.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const local = await import('../src/tools/local.js');
const { napCheck, verifyListingPages, mergeSavedListings, deps } = local;
const { extractResult, clearGotoCache } = await import('../src/data/dataforseo.js');

const realGotoFetch = deps.gotoFetch;
before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); clearGotoCache(); deps.gotoFetch = realGotoFetch; });
after(async () => { deps.gotoFetch = realGotoFetch; const { closePool } = await import('../src/db.js'); await closePool(); });

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const BIZ = { name: 'Acme Roofing', phone: '859-555-0100', address: '' };
const link = (p) => `https://google.com/goto?url=${p}&gsessionid=s1`;
const google = (map) => {
  const f = async (url, opts) => {
    f.calls.push(url);
    assert.equal(opts.redirect, 'manual');
    const loc = map[new URL(url).searchParams.get('url')];
    return loc ? { status: 302, headers: new Headers({ location: loc }) } : { status: 200, headers: new Headers() };
  };
  f.calls = [];
  return f;
};
const page = (body) => ({ ok: true, status: 200, text: async () => `<html><body>${body}</body></html>` });
const SERP_ITEMS = () => [
  { type: 'organic', domain: 'google.com', url: link('YELP'), breadcrumb: 'https://m.yelp.com › biz › Acme Roofing-richmond', title: 'Acme Roofing - Richmond, KY', description: 'Call (859) 555-0100' },
  { type: 'organic', domain: 'google.com', url: link('FB'), breadcrumb: '170+ followers', website_name: 'Facebook · Acme Roofing', title: 'Acme Roofing | Richmond KY', description: '(859) 555-0100' },
  { type: 'organic', domain: 'google.com', url: link('BBB'), breadcrumb: 'https://www.bbb.org › us › ky › richmond', title: 'Acme Roofing | BBB Business Profile', description: 'Acme Roofing, Richmond KY' },
];
const serpItems = () => extractResult({ tasks: [{ result: [{ items: SERP_ITEMS() }] }] })[0].items.map((it) => ({ domain: it.domain, url: it.url, goto_url: it.goto_url, url_exact: it.url_exact, title: it.title, description: it.description }));

test('napCheck finds wrapped directory results by their real site and keeps the goto link beside the site root', () => {
  const { rows, summary } = napCheck(serpItems(), BIZ);
  const yelp = rows.find((r) => r.domain === 'yelp.com');
  assert.equal(yelp.found, true);
  assert.equal(yelp.url, 'https://m.yelp.com/');
  assert.equal(yelp.url_exact, false);
  assert.equal(yelp.goto_url, link('YELP'));
  assert.equal(rows.find((r) => r.domain === 'facebook.com').found, true, 'a social result is found by website_name');
  assert.equal(summary.found, 3);
  const plain = napCheck([{ domain: 'www.yelp.com', url: 'https://www.yelp.com/biz/crr', title: 'Acme Roofing', description: '(859) 555-0100' }], BIZ).rows.find((r) => r.domain === 'yelp.com');
  assert.equal(plain.goto_url, undefined, 'an unwrapped result adds no goto fields');
  assert.equal(plain.url_exact, undefined);
});

test('verify resolves goto links first, fetches the exact page, and never fetches a goto link or a stand-in site root', async () => {
  const rows = [
    { directory: 'Yelp', domain: 'yelp.com', found: true, url: 'https://m.yelp.com/', url_exact: false, goto_url: link('YELP') },
    { directory: 'BBB', domain: 'bbb.org', found: true, url: 'https://www.bbb.org/', url_exact: false, goto_url: link('BBB') },
    // A check stored before D-473 holds the goto link itself as url.
    { directory: 'Facebook', domain: 'facebook.com', found: true, url: link('FB') },
    { directory: 'Angi', domain: 'angi.com', found: true, url: 'https://www.angi.com/companylist/us/ky/richmond/Acme Roofing.htm' },
  ];
  const g = google({ YELP: 'https://www.yelp.com/biz/Acme Roofing-richmond', FB: 'https://www.facebook.com/Acme Roofing/' });
  const fetched = [];
  const out = await verifyListingPages(rows, BIZ, async (url) => { fetched.push(url); return page('Acme Roofing (859) 555-0100'); }, { gotoFetch: g });
  assert.deepEqual(fetched.sort(), ['https://www.angi.com/companylist/us/ky/richmond/Acme Roofing.htm', 'https://www.facebook.com/Acme Roofing/', 'https://www.yelp.com/biz/Acme Roofing-richmond']);
  const by = Object.fromEntries(out.map((r) => [r.domain, r]));
  assert.equal(by['yelp.com'].url, 'https://www.yelp.com/biz/Acme Roofing-richmond');
  assert.equal(by['yelp.com'].url_exact, true);
  assert.equal(by['yelp.com'].page.status, 'page match');
  assert.equal(by['facebook.com'].url, 'https://www.facebook.com/Acme Roofing/');
  assert.equal(by['bbb.org'].page.checked, false);
  assert.equal(by['bbb.org'].page.status, 'page not fetched');
  assert.match(by['bbb.org'].page.detail, /Google hid/);
  assert.equal(by['bbb.org'].url, 'https://www.bbb.org/');
});

test('a saved listing URL replaces the SERP row and drops its goto fields', () => {
  const merged = mergeSavedListings([{ directory: 'Yelp', domain: 'yelp.com', found: true, url: 'https://m.yelp.com/', url_exact: false, goto_url: link('YELP'), status: 'match' }], [{ directory: 'yelp.com', url: 'https://www.yelp.com/biz/crr' }]);
  const yelp = merged.find((r) => r.domain === 'yelp.com');
  assert.equal(yelp.url, 'https://www.yelp.com/biz/crr');
  assert.equal(yelp.goto_url, undefined);
  assert.equal(yelp.url_exact, undefined);
});

test('listings check: the stored check holds exact listing pages, not goto links', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t-goto", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const dfs = { call: async () => ({ result: extractResult({ tasks: [{ result: [{ items: SERP_ITEMS() }] }] }), cost: 0.002, cached: false, fetchedAt: new Date() }), isConfigured: () => true };
  const g = google({ YELP: 'https://www.yelp.com/biz/Acme Roofing-richmond', FB: 'https://www.facebook.com/Acme Roofing/' });
  deps.gotoFetch = g;
  const ctx = { req: { query: { action: 'check', business: 'Acme Roofing', phone: '859-555-0100' } }, user: { id: 1 }, workspace: { id: ws.insertId, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], input: { run: true, location: 1017874 }, dfs, log: { info() {}, error() {} } };
  const vm = await getTool('local/listings').handler(ctx);
  assert.equal(vm.state, 'ok');
  assert.ok(g.calls.length <= 3, 'one request per found directory at most (the second SERP repeats the same links)');
  const stored = pj((await one('SELECT results FROM listing_checks ORDER BY id DESC LIMIT 1')).results);
  const by = Object.fromEntries(stored.rows.map((r) => [r.domain, r]));
  assert.equal(by['yelp.com'].url, 'https://www.yelp.com/biz/Acme Roofing-richmond');
  assert.equal(by['yelp.com'].url_exact, true);
  assert.equal(by['facebook.com'].url, 'https://www.facebook.com/Acme Roofing/');
  assert.equal(by['bbb.org'].url, 'https://www.bbb.org/');
  assert.equal(by['bbb.org'].url_exact, false);
  assert.ok(stored.rows.every((r) => !String(r.url || '').includes('google.com/goto')));
});

test('a "not ours" directory row (a list page) is not resolved: nobody fetches it', async () => {
  const g = google({ LIST: 'https://www.yelp.com/search?find_desc=roofing' });
  const rows = await local.resolveListingRows([{ directory: 'Yelp', domain: 'yelp.com', found: false, status: 'not ours', url: 'https://www.yelp.com/', url_exact: false, goto_url: link('LIST') }], { fetchImpl: g });
  assert.equal(g.calls.length, 0);
  assert.equal(rows[0].url, 'https://www.yelp.com/');
});

test('a goto link that answers with a page on another site than the directory is refused: the row keeps its stand-in', async () => {
  const g = google({ YELP: 'https://some-other-site.com/Acme Roofing', BBB: 'https://www.bbb.org/us/ky/richmond/profile/roofing/Acme Roofing' });
  const rows = await local.resolveListingRows([
    { directory: 'Yelp', domain: 'yelp.com', found: true, status: 'match', url: 'https://m.yelp.com/', url_exact: false, goto_url: link('YELP') },
    { directory: 'BBB', domain: 'bbb.org', found: true, status: 'match', url: 'https://www.bbb.org/', url_exact: false, goto_url: link('BBB') },
  ], { fetchImpl: g });
  assert.equal(rows[0].url_exact, false);
  assert.equal(rows[0].url, 'https://m.yelp.com/');
  assert.equal(rows[1].url_exact, true);
  assert.equal(rows[1].url, 'https://www.bbb.org/us/ky/richmond/profile/roofing/Acme Roofing');
});
