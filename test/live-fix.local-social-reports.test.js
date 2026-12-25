// Live-check fixes 2026-10-12, area local-social-reports. Each test reproduces one defect seen on the live site
// (project 2, acmeroofing.example) against the test DB; no live DataForSEO, GoHighLevel, Meta or Claude call.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.META_PAGE_TOKEN;
delete process.env.META_PAGE_ID;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const local = await import('../src/tools/local.js');
const audit = await import('../src/harvest/gbp-audit.js');
const harvest = await import('../src/tools/harvest.js');
const assetsLib = await import('../src/harvest/assets.js');
const gbp = await import('../src/social/gbp.js');
const publish = await import('../src/jobs/social_publish.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => {
  await resetTables();
  assetsLib.resetSeededFlag();
  config.anthropicKey = '';
  config.meta.pageToken = '';
  config.ghl.pit = 'pit-test'; config.ghl.locationId = 'LOC1'; config.ghl.locationIdRealty = ''; config.ghl.pitRealty = '';
  gbp.clearCache();
});
after(async () => { config.anthropicKey = ''; config.meta.pageToken = ''; config.ghl.pit = ''; config.ghl.locationId = ''; const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t-live", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const ctx = ({ workspace, project }, input = {}, query = {}) => ({ req: { query, auth: { user: { ui_mode: 'advanced', role: 'owner' } } }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', run: false, ...input }, dfs: null, log: { info() {}, error() {} } });

// The shape DataForSEO my_business_info returns (project 2 snapshot id 3, 2026-10-05): hours live under work_time.
const day = [{ open: { hour: 8, minute: 0 }, close: { hour: 16, minute: 0 } }];
const LIVE_PROFILE = {
  type: 'google_business_info', title: 'Acme Roofing', category: 'Roofing contractor', additional_categories: ['Gutter service'],
  description: 'x'.repeat(300), cid: '18122406535799358842', address: null, phone: '+15550100100', url: 'https://acmeroofing.example/', domain: 'acmeroofing.example',
  total_photos: 12, latitude: 37.8298, longitude: -84.0033, is_claimed: true, attributes: { available_attributes: { a: ['1', '2', '3'] } },
  rating: { value: 5, votes_count: 7 },
  work_time: { work_hours: { timetable: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: null, sunday: null }, current_status: 'close' } },
};

// ---------- 1. GBP hours read from the live path ----------
test('LIVE local/gbp hours: the live work_time.work_hours timetable scores 5 days as a pass; the profile card shows the status', async () => {
  const s = local.scoreGbp(LIVE_PROFILE, {});
  const hours = s.checks.find((c) => c.id === 'hours');
  assert.equal(hours.status, 'pass', hours.detail);
  assert.equal(hours.earned, 10);
  assert.equal(hours.detail, '5 day(s) with hours');
  const seeded = await seed();
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [seeded.project.id, JSON.stringify({ profile: LIVE_PROFILE })]);
  const vm = await getTool('local/dashboard').handler(ctx(seeded));
  const card = vm.tables.find((t) => t.title === 'Profile card');
  assert.equal(card.rows.find((r) => r.field === 'Status').value, 'close');
});

// ---------- 2. GBP audit and GBP Optimization show the same rubric score ----------
test('LIVE local/gbp-audit: the GBP Optimization rubric KPI equals the GBP Optimization page and the dashboard (reviews counted)', async () => {
  const s = await seed();
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: LIVE_PROFILE })]);
  for (let i = 0; i < 7; i++) await q('INSERT INTO reviews (project_id, review_id, rating, owner_answer) VALUES (?, ?, 5, "Thank you")', [s.project.id, `r${i}`]);
  const res = audit.scoreGbpAudit({ info: { title: 'Acme Roofing', category: 'Roofing contractor', cid: '123' } });
  await q('INSERT INTO gbp_audits (workspace_id, cid, label, state, result, raw, started_at, finished_at) VALUES (?, "123", "CRR", "done", ?, ?, NOW(), NOW())', [s.workspace.id, JSON.stringify(res), JSON.stringify({})]);
  const opt = await getTool('local/gbp-optimization').handler(ctx(s));
  const optScore = opt.kpis.find((k) => k.label === 'GBP score').value;
  const dash = await getTool('local/dashboard').handler(ctx(s));
  assert.equal(dash.kpis.find((k) => k.label === 'GBP score').value, optScore);
  const vm = await getTool('local/gbp-audit').handler({ ...ctx(s, {}, { cid: '123' }), input: { cid: '123', run: false } });
  assert.equal(vm.state, 'ok', vm.message);
  const k = vm.kpis.find((x) => x.label === 'GBP Optimization rubric');
  assert.equal(k.value, `${optScore}/100`, 'same snapshot, same rubric, same inputs');
  assert.equal(vm.extra.optimizationScore, optScore);
  assert.doesNotMatch(k.sub, /different rubric/);
});

// ---------- 3. Map grid centre for a service-area business ----------
test('LIVE local/map-rank: a service-area profile (no address) centres the grid on the project city, not its hidden-address pin', () => {
  const project = { location_code: 1017874, settings: null, name: 'Acme Roofing', domain: 'acmeroofing.example' };
  const sab = local.businessFor(project, {}, { data: { profile: LIVE_PROFILE } });
  assert.equal(sab.latLonSource, 'city centre (Richmond KY)');
  assert.equal(sab.lat, 37.7479);
  assert.equal(sab.lon, -84.2947);
  const shop = local.businessFor(project, {}, { data: { profile: { ...LIVE_PROFILE, address: '123 Main St, Richmond, KY 40475' } } });
  assert.equal(shop.latLonSource, 'GBP snapshot');
  assert.equal(shop.lat, 37.8298);
  const set = local.businessFor({ ...project, settings: JSON.stringify({ lat: 37.75, lon: -84.29 }) }, {}, { data: { profile: LIVE_PROFILE } });
  assert.equal(set.latLonSource, 'project settings');
});

// ---------- 4. GBP description: a failed last attempt is not hidden behind "No drafts yet" ----------
test('LIVE local/gbp-description: with no draft ever and a failed last attempt, the message names the failure', async () => {
  const s = await seed();
  config.anthropicKey = 'k';
  await q('INSERT INTO quick_drafts (workspace_id, project_id, tool, input, data, created_at) VALUES (?, ?, "gbp-description", ?, ?, "2026-10-05 05:44:47")', [s.workspace.id, s.project.id, JSON.stringify({ notes: '' }), JSON.stringify({ variants: [], reason: 'no description returned' })]);
  const vm = await getTool('local/gbp-description').handler(ctx(s));
  assert.equal(vm.extra.failure.reason, 'no description returned');
  assert.doesNotMatch(vm.message, /^No drafts yet/);
  assert.match(vm.message, /2026-10-05 05:44 UTC/);
  assert.match(vm.message, /no description returned/);
});

// ---------- 5. GBP posts stuck in the GoHighLevel hand-off ----------
const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('LIVE social: a submitted GBP post is polled on its own schedule, not only when another post comes due', async () => {
  const s = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, status, external_id, location_key, scheduled_at) VALUES (?, "gbp", "Fall gutter check", "submitted", "P15", "crr", NOW() - INTERVAL 1 DAY)', [s.project.id]);
  const n = await publish.ensureSocialPublishSweep();
  assert.ok(n > 0, 'a submitted post needs the sweep');
  const job = await one('SELECT id FROM jobs WHERE type = "social_publish" AND state = "queued"');
  assert.ok(job, 'sweep queued');
});

test('LIVE social: a post stuck in "submitting" is matched to its one GoHighLevel post and resolved; two matches stay held', async () => {
  const s = await seed();
  const body = 'Storm season roof check for Richmond homes';
  const ins = await q('INSERT INTO social_posts (project_id, channel, body, status, account_id, location_key, error, scheduled_at, created_at) VALUES (?, "gbp", ?, "submitting", "acc1", "crr", "Submission outcome unknown; reconcile in GoHighLevel before retrying.", NOW() - INTERVAL 8 DAY, NOW() - INTERVAL 9 DAY)', [s.project.id, body]);
  const lists = [];
  const ghlTime = new Date(Date.now() - 8 * 86400000);
  const http = async (url, opts) => {
    if (url.endsWith('/posts/list')) { lists.push(JSON.parse(opts.body)); return jsonRes(200, { results: { posts: [{ _id: 'P11', summary: body, status: 'published', createdAt: ghlTime.toISOString(), publishedAt: ghlTime.toISOString() }, { _id: 'PX', summary: 'Other caption', status: 'published', createdAt: ghlTime.toISOString() }] } }); }
    if (/\/posts\/P11$/.test(url)) return jsonRes(200, { results: { post: { _id: 'P11', summary: body, status: 'published', publishedAt: ghlTime.toISOString() } } });
    return jsonRes(404, { message: 'not found' });
  };
  const r = await gbp.pollSubmitted({ http });
  assert.equal(lists.length, 1);
  assert.equal(lists[0].accounts, 'acc1');
  const row = await one('SELECT status, external_id, published_at, error FROM social_posts WHERE id = ?', [ins.insertId]);
  assert.equal(row.status, 'published');
  assert.equal(row.external_id, 'P11');
  assert.equal(row.error, null);
  assert.ok(Math.abs(new Date(row.published_at).getTime() - ghlTime.getTime()) < 2000, 'published_at is GoHighLevel\'s publish time, not the check time');
  assert.equal(r.reconciled, 1);

  // Two posts with the same caption: ambiguous, nothing is written.
  const ins2 = await q('INSERT INTO social_posts (project_id, channel, body, status, account_id, location_key, error, claimed_at) VALUES (?, "gbp", "Twin caption", "submitting", "acc1", "crr", "Submission outcome unknown", NOW() - INTERVAL 1 MINUTE)', [s.project.id]);
  const twin = async (url) => (url.endsWith('/posts/list') ? jsonRes(200, { results: { posts: [{ _id: 'A', summary: 'Twin caption', status: 'published', createdAt: new Date().toISOString() }, { _id: 'B', summary: 'Twin caption', status: 'published', createdAt: new Date().toISOString() }] } }) : jsonRes(404, {}));
  await gbp.pollSubmitted({ http: twin });
  const held = await one('SELECT status, external_id FROM social_posts WHERE id = ?', [ins2.insertId]);
  assert.equal(held.status, 'submitting');
  assert.equal(held.external_id, null);
  // A held submitting row also keeps the sweep running so it is checked again.
  assert.ok(await publish.ensureSocialPublishSweep() > 0);
});

// ---------- 6. Social dashboard: GBP posts handed to GoHighLevel are counted and named ----------
test('LIVE social/dashboard: posts awaiting GoHighLevel are counted, and Published names the channel that sent it', async () => {
  const s = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, status, external_id) VALUES (?, "gbp", "a", "published", "P12"), (?, "gbp", "b", "submitted", "P15"), (?, "gbp", "c", "submitting", NULL)', [s.project.id, s.project.id, s.project.id]);
  const vm = await getTool('social/dashboard').handler(ctx(s));
  const pub = vm.kpis.find((k) => k.label === 'Published');
  assert.equal(pub.value, 1);
  assert.doesNotMatch(pub.sub, /Meta Graph/);
  assert.match(pub.sub, /GoHighLevel/);
  const wait = vm.kpis.find((k) => /GoHighLevel/.test(k.label) && k.label !== 'Published');
  assert.ok(wait, 'a KPI for posts handed to GoHighLevel');
  assert.equal(wait.value, 2);
  assert.match(wait.sub, /1 outcome unknown/);
});

// ---------- 7. Content insights: an impossible 0 unique viewers is not shown as a count ----------
test('LIVE social/content-insights: viewers 0 next to views > 0 is shown as unavailable, not 0', async () => {
  const s = await seed();
  config.meta.pageToken = 'tok'; process.env.META_PAGE_ID = '42';
  const real = globalThis.fetch;
  globalThis.fetch = async () => jsonRes(200, { data: [
    { id: '1', message: 'a', created_time: '2026-10-01T00:00:00+0000', insights: { data: [{ name: 'post_media_view', values: [{ value: 11 }] }, { name: 'post_total_media_view_unique', values: [{ value: 0 }] }, { name: 'post_clicks', values: [{ value: 1 }] }] } },
    { id: '2', message: 'b', created_time: '2026-10-02T00:00:00+0000', insights: { data: [{ name: 'post_media_view', values: [{ value: 9 }] }, { name: 'post_total_media_view_unique', values: [{ value: 0 }] }, { name: 'post_clicks', values: [{ value: 0 }] }] } },
  ] });
  try {
    const vm = await getTool('social/content-insights').handler(ctx(s));
    assert.equal(vm.state, 'ok', vm.message);
    assert.ok(vm.tables[0].rows.every((r) => r.viewers === null), 'impossible zeros become blank');
    assert.equal(vm.kpis.find((k) => k.label === 'Views').value, 20);
    assert.equal(vm.kpis.find((k) => k.label === 'Viewers').value, 'unavailable');
    assert.match(vm.message || '', /unique viewers/i);
  } finally { globalThis.fetch = real; delete process.env.META_PAGE_ID; config.meta.pageToken = ''; }
});

// ---------- 8. Portfolio audit: the KPI and the problems list use one rule; old runs are flagged ----------
test('LIVE reports/portfolio-audit: the problems KPI counts the same sites as extra.problems; a week-old run is flagged stale', async () => {
  const s = await seed();
  const sites = (await assetsLib.listAssets()).filter(assetsLib.canFetch);
  assert.ok(sites.length >= 3);
  const [low, down] = sites;
  const full = '<html lang="en"><head><title>Site</title><meta name="description" content="d"><link rel="canonical" href="URL"></head><body>hi</body></html>';
  const saved = harvest.deps.fetch;
  harvest.deps.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith(down.url)) throw new Error('timeout after 9000 ms');
    const body = u.startsWith(low.url) ? '<html><body>bare</body></html>' : full.replace('URL', u);
    return { status: 200, url: u, redirected: false, headers: new Map(), text: async () => body };
  };
  try {
    const user = { id: 1, role: 'owner' };
    await getTool('reports/portfolio-audit').handler({ ...ctx(s, {}, { run: '1', action: 'run_all' }), user });
    let vm = await getTool('reports/portfolio-audit').handler({ ...ctx(s), user });
    const lowRow = vm.tables[0].rows.find((r) => r.site === low.name);
    assert.equal(lowRow.status, '200');
    assert.ok(lowRow.score < 60, `bare page scores ${lowRow.score}`);
    const kpi = vm.kpis.find((k) => /attention|Not 2xx/.test(k.label));
    assert.equal(kpi.value, vm.extra.problems.length, 'KPI and list agree');
    assert.ok(vm.extra.problems.includes(low.name) && vm.extra.problems.includes(down.name));
    assert.deepEqual(vm.extra.down, [down.name]);
    assert.deepEqual(vm.extra.lowScore, [low.name]);
    assert.doesNotMatch(vm.kpis[0].sub, /stale/);
    await q('UPDATE asset_checks SET checked_at = NOW() - INTERVAL 8 DAY');
    vm = await getTool('reports/portfolio-audit').handler({ ...ctx(s), user });
    assert.match(vm.kpis[0].sub, /stale: 8 days old/);
    assert.match(vm.message || vm.flash || '', /8 days old/);
  } finally { harvest.deps.fetch = saved; }
});

// ---------- 10. Review fix: "Waiting on GoHighLevel" counts GBP rows only; a stuck Facebook post is shown on its own ----------
test('REVIEW social/dashboard: a Facebook post left in "submitting" is not counted as waiting on GoHighLevel', async () => {
  const s = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, status, external_id, error) VALUES (?, "gbp", "b", "submitted", "P15", NULL), (?, "gbp", "c", "submitting", NULL, "Submission outcome unknown; reconcile in GoHighLevel"), (?, "facebook", "d", "submitting", NULL, "Submission outcome unknown; reconcile in Facebook")', [s.project.id, s.project.id, s.project.id]);
  const vm = await getTool('social/dashboard').handler(ctx(s));
  const wait = vm.kpis.find((k) => k.label === 'Waiting on GoHighLevel');
  assert.equal(wait.value, 2, 'one GBP submitting + one GBP submitted; the Facebook row is not GoHighLevel\'s');
  assert.match(wait.sub, /^1 outcome unknown/);
  const fb = vm.kpis.find((k) => /outcome unknown/i.test(k.label));
  assert.ok(fb, 'a stuck non-GBP post has its own KPI');
  assert.equal(fb.value, 1);
  assert.match(fb.sub, /facebook via Meta Graph: 1/);
  assert.doesNotMatch(fb.sub, /GoHighLevel/);
});

// ---------- 11. Review fix: the check-back only links a GoHighLevel post created after the submit attempt ----------
test('REVIEW social: reconcile ignores a same-caption post made before the submit, one with no createdAt, and one another row holds', async () => {
  const s = await seed();
  const body = 'Hand-posted caption about gutter guards';
  // Draft written 20 days ago, submitted (claimed) 1 day ago. A hand-made post with the same caption 10 days ago is not ours.
  const ins = await q('INSERT INTO social_posts (project_id, channel, body, status, account_id, location_key, error, created_at, claimed_at) VALUES (?, "gbp", ?, "submitting", "acc1", "crr", "Submission outcome unknown; reconcile in GoHighLevel before retrying.", NOW() - INTERVAL 20 DAY, NOW() - INTERVAL 1 DAY)', [s.project.id, body]);
  const before = new Date(Date.now() - 10 * 86400000).toISOString();
  const after = new Date(Date.now() - 23 * 3600000).toISOString();
  let posts = [{ _id: 'HAND', summary: body, status: 'published', createdAt: before }];
  const http = async (url) => (url.endsWith('/posts/list') ? jsonRes(200, { results: { posts } }) : /\/posts\/OURS$/.test(url) ? jsonRes(200, { results: { post: { _id: 'OURS', summary: body, status: 'pending' } } }) : jsonRes(404, {}));
  const row = () => one('SELECT status, external_id FROM social_posts WHERE id = ?', [ins.insertId]);
  await gbp.pollSubmitted({ http });
  assert.deepEqual({ ...(await row()) }, { status: 'submitting', external_id: null }, 'a post created before the submit attempt is not a receipt');

  posts = [{ _id: 'NODATE', summary: body, status: 'published' }];
  await gbp.pollSubmitted({ http });
  assert.deepEqual({ ...(await row()) }, { status: 'submitting', external_id: null }, 'a post with no createdAt is not a receipt');

  await q('INSERT INTO social_posts (project_id, channel, body, status, external_id) VALUES (?, "gbp", ?, "published", "OURS")', [s.project.id, body]);
  posts = [{ _id: 'OURS', summary: body, status: 'pending', createdAt: after }];
  await gbp.pollSubmitted({ http });
  assert.deepEqual({ ...(await row()) }, { status: 'submitting', external_id: null }, 'an id another row already holds is not linked twice');

  await q('DELETE FROM social_posts WHERE external_id = "OURS"');
  const r = await gbp.pollSubmitted({ http });
  assert.equal(r.reconciled, 1);
  assert.deepEqual({ ...(await row()) }, { status: 'submitted', external_id: 'OURS' }, 'the one post created after the submit is linked');
});

test('REVIEW social: claiming a GBP post for submit stamps claimed_at, the floor the check-back uses', async () => {
  const s = await seed();
  const ins = await q('INSERT INTO social_posts (project_id, channel, body, status, created_at) VALUES (?, "gbp", "Roof check before winter", "scheduled", NOW() - INTERVAL 15 DAY)', [s.project.id]);
  const post = await one('SELECT * FROM social_posts WHERE id = ?', [ins.insertId]);
  const http = async (url) => {
    if (url.endsWith('/accounts')) return jsonRes(200, { results: { accounts: [{ id: 'acc1', name: 'Acme Roofing', platform: 'google' }] } });
    throw new Error('stub connection lost after server accepted request');
  };
  const r = await gbp.publishGbpPost(post, { http });
  assert.ok(r.held, JSON.stringify(r));
  const row = await one('SELECT status, claimed_at, TIMESTAMPDIFF(SECOND, claimed_at, NOW()) AS age FROM social_posts WHERE id = ?', [ins.insertId]);
  assert.equal(row.status, 'submitting');
  assert.ok(row.claimed_at, 'claim time stored');
  assert.ok(Number(row.age) < 120, 'claim time is the submit attempt, not the draft time');
});

// ---------- 12. Review fix: a partial Viewers sum is not shown as the total ----------
test('REVIEW social/content-insights: with one real viewer count and one impossible 0, the Viewers total is unavailable, matching the note', async () => {
  const s = await seed();
  config.meta.pageToken = 'tok'; process.env.META_PAGE_ID = '42';
  const real = globalThis.fetch;
  globalThis.fetch = async () => jsonRes(200, { data: [
    { id: '1', message: 'a', created_time: '2026-10-01T00:00:00+0000', insights: { data: [{ name: 'post_media_view', values: [{ value: 11 }] }, { name: 'post_total_media_view_unique', values: [{ value: 7 }] }] } },
    { id: '2', message: 'b', created_time: '2026-10-02T00:00:00+0000', insights: { data: [{ name: 'post_media_view', values: [{ value: 9 }] }, { name: 'post_total_media_view_unique', values: [{ value: 0 }] }] } },
  ] });
  try {
    const vm = await getTool('social/content-insights').handler(ctx(s));
    assert.equal(vm.tables[0].rows[0].viewers, 7, 'a real count stays in its row');
    assert.equal(vm.tables[0].rows[1].viewers, null);
    assert.equal(vm.kpis.find((k) => k.label === 'Viewers').value, 'unavailable', 'a sum missing a post is not the total');
    assert.match(vm.message || '', /Viewers total as unavailable/);
  } finally { globalThis.fetch = real; delete process.env.META_PAGE_ID; config.meta.pageToken = ''; }
});
