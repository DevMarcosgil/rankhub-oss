import { browserRequest } from './helpers.js';
// Lane B: local drafts through the publish gate, listing page verification, social scheduler caps, reports exports/cadence.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, reportLink } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.SMTP_HOST;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const local = await import('../src/tools/local.js');
const sched = await import('../src/social/scheduler.js');
const reports = await import('../src/tools/reports.js');
const reportJob = await import('../src/jobs/report_email.js');
const { tick } = await import('../src/jobs.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = 'test-key'; });

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'b@example.com', password: 'longenough123', name: 'B', workspace: 'B Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  return { cookie, project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces') };
}

// ---------- local: drafts through the gate ----------
test('draftThroughGate: a phone number in a GBP draft is rejected, regenerated once, and a still-bad draft is flagged', async () => {
  const seen = [];
  const good = await local.draftThroughGate({ system: 's', user: 'u' }, async ({ user }) => { seen.push(user); return { text: seen.length === 1 ? 'Call us at (859) 555-0100 for a free roof check.' : 'Book a roof check with our team today.', usage: { output: 20 }, model: 'm' }; });
  assert.equal(good.ok, true);
  assert.equal(good.retried, true);
  assert.match(seen[1], /rejected by the publish gate: SPL-G1/);
  assert.doesNotMatch(good.out.text, /555/);
  const bad = await local.draftThroughGate({ system: 's', user: 'u' }, async () => ({ text: 'Ring 859-555-0100 now.', usage: {}, model: 'm' }));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.failing, ['SPL-G1']);
  const clean = await local.draftThroughGate({ system: 's', user: 'u' }, async () => ({ text: 'Thank you for trusting us with your roof.', usage: {}, model: 'm' }));
  assert.equal(clean.retried, false);
});

test('review reply and GBP post drafts run the gate: clean ones become drafts, phone numbers never become a reply draft', async () => {
  const s = await signup();
  await q('INSERT INTO reviews (project_id, review_id, author, rating, text) VALUES (?, "r1", "Ann", 5, "Great crew")', [s.project.id]);
  const ctx = (query) => ({ req: { query }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { run: true, tab: '' }, dfs: { isConfigured: () => true, call: async () => ({ result: [], cost: 0 }) } });
  local.deps.claude = async () => ({ text: 'Thank you, Ann. Call 859-555-0101 any time.', usage: { output: 9 }, model: 'm' });
  let vm = await getTool('local/reviews').handler(ctx({ action: 'draft', review_id: 'r1' }));
  assert.match(vm.message, /blocked by the publish gate \(SPL-G1\)/);
  assert.equal((await one('SELECT reply_draft FROM reviews')).reply_draft, null);
  const doc = await one('SELECT meta FROM content_docs WHERE kind = "reply"');
  assert.equal((typeof doc.meta === 'string' ? JSON.parse(doc.meta) : doc.meta).qa.ok, false);

  local.deps.claude = async () => ({ text: 'Thank you, Ann. We are glad the crew did right by you.', usage: { output: 9 }, model: 'm' });
  vm = await getTool('local/reviews').handler(ctx({ action: 'draft', review_id: 'r1' }));
  assert.match(vm.message, /Draft written/);
  assert.match((await one('SELECT reply_draft FROM reviews')).reply_draft, /glad the crew/);

  vm = await getTool('local/gbp-agent').handler(ctx({ action: 'post', topic: 'spring roof checks', post_type: 'update' }));
  assert.match(vm.message, /BLOCKED|passed the publish gate/);
  local.deps.claude = async () => ({ text: 'Spring is a good time to check your roof for winter damage. Learn more on our site.', usage: { output: 15 }, model: 'm' });
  vm = await getTool('local/gbp-agent').handler(ctx({ action: 'post', topic: 'spring roof checks', post_type: 'update' }));
  assert.match(vm.message, /passed the publish gate/);
  assert.match(JSON.stringify(vm.tables[0].rows), /passed/);
});

test('pageNap reads name, phone and street number from a listing page; verifyListingPages fetches ourselves and survives blocked directories', async () => {
  const biz = { name: 'Acme Roofing', phone: '(859) 555-0100', address: '123 Main St, Richmond, KY' };
  const good = local.pageNap('<html><script>var x=1</script><body><h1>Acme Roofing, LLC</h1><p>Call (859) 555-0100 &nbsp; 123 Main St</p></body></html>', biz);
  assert.equal(good.status, 'page match');
  assert.equal(good.address, true);
  assert.equal(local.pageNap('<p>Acme Roofing 859-555-9999</p>', biz).status, 'page phone mismatch');
  assert.equal(local.pageNap('<p>Some Other Roofing 859-555-0100</p>', biz).status, 'page name differs');
  assert.equal(local.pageNap('<p>Acme Roofing</p>', biz).status, 'page phone not shown');
  const rows = [
    { directory: 'Yelp', found: true, url: 'https://www.yelp.com/biz/crr' },
    { directory: 'BBB', found: true, url: 'https://www.bbb.org/crr' },
    { directory: 'Angi', found: true, url: 'https://www.angi.com/crr' },
    { directory: 'Houzz', found: false, url: null },
  ];
  const out = await local.verifyListingPages(rows, biz, async (url) => {
    if (url.includes('bbb')) return { ok: false, status: 403, text: async () => '' };
    if (url.includes('angi')) throw new Error('timeout');
    return { ok: true, status: 200, text: async () => '<h1>Acme Roofing</h1> (859) 555-0100' };
  });
  assert.equal(out[0].page.status, 'page match');
  assert.match(out[1].page.status, /page 403/);
  assert.equal(out[2].page.status, 'page not fetched');
  assert.equal(out[3].page, undefined);
});

test('listings: Verify pages action fetches found pages, stores a new check, reports consistency %', async () => {
  const s = await signup();
  await q('INSERT INTO listing_checks (project_id, results) VALUES (?, ?)', [s.project.id, JSON.stringify({ rows: [{ directory: 'Yelp', domain: 'yelp.com', found: true, url: 'https://www.yelp.com/biz/crr', status: 'match', detail: '' }, { directory: 'Houzz', found: false }], summary: { found: 1, match: 1, mismatch: 0 }, queries: ['a'], serpItems: 3, business: { name: 'Acme Roofing', phone: '(859) 555-0100', address: '' } })]);
  local.deps.fetch = async () => ({ ok: true, status: 200, text: async () => '<h1>Acme Roofing</h1> (859) 555-0100' });
  const vm = await getTool('local/listings').handler({ req: { query: { action: 'verify', business: 'Acme Roofing', phone: '(859) 555-0100' } }, workspace: s.workspace, plan: PLANS.internal, project: s.project, input: { run: true }, dfs: { call: async () => { throw new Error('no paid call'); } } });
  assert.match(vm.message, /Fetched 1 of 1/);
  assert.equal(vm.kpis.find((k) => k.label === 'Citation consistency').value, '100%');
  assert.equal(vm.tables[0].rows[0].page, 'page match');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM listing_checks')).n), 2);
  local.deps.fetch = (...a) => globalThis.fetch(...a);
});

// ---------- social scheduler ----------
test('scheduler: caps come from the rules pack; FB group needs an image; a full day is refused unless overridden', async () => {
  const caps = sched.capsFromRules();
  assert.deepEqual({ pinterest: caps.pinterest.perDay, instagram: caps.instagram.perDay, facebook: caps.facebook.perDay, tiktok: caps.tiktok.perDay }, { pinterest: 5, instagram: 1, facebook: 2, tiktok: 4 });
  const s = await signup();
  const base = { workspaceId: s.workspace.id, projectId: s.project.id };
  // FB group without an image: blocked by SPL-F1, saved as a draft with the ids
  let r = await sched.schedulePost({ ...base, channel: 'fb_group', body: 'Roof tip of the week for our neighbours.', scheduledAt: '2030-01-10T15:00' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'gate');
  assert.ok(r.failing.includes('SPL-F1'));
  assert.equal((await one('SELECT status FROM social_posts WHERE id = ?', [r.id])).status, 'draft');
  // with an image: scheduled as a queued plan
  r = await sched.schedulePost({ ...base, channel: 'fb_group', body: 'Roof tip of the week for our neighbours.', mediaUrl: 'https://cdn.example.com/roof.jpg', scheduledAt: '2030-01-10T15:00' });
  assert.equal(r.ok, true);
  assert.match((await one('SELECT error FROM social_posts WHERE id = ?', [r.id])).error, /queued as a plan only/);
  // instagram cap is 1/day
  r = await sched.schedulePost({ ...base, channel: 'instagram', body: 'Before and after: a new flat roof in Richmond.', mediaUrl: 'https://cdn.example.com/a.jpg', scheduledAt: '2030-01-11T15:00' });
  assert.equal(r.ok, true);
  r = await sched.schedulePost({ ...base, channel: 'instagram', body: 'A second, different post on the same day about gutters.', mediaUrl: 'https://cdn.example.com/b.jpg', scheduledAt: '2030-01-11T18:00' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cap');
  assert.equal(r.cap.perDay, 1);
  r = await sched.schedulePost({ ...base, channel: 'instagram', body: 'A second, different post on the same day about gutters.', mediaUrl: 'https://cdn.example.com/b.jpg', scheduledAt: '2030-01-11T18:00', allowOverCap: true });
  assert.equal(r.ok, true);
  // GBP posts never carry a phone number
  r = await sched.schedulePost({ ...base, channel: 'gbp', body: 'Free estimates, call 859-555-0100.' });
  assert.equal(r.ok, false);
  assert.ok(r.failing.includes('SPL-G1'));
});

test('poster page: scheduler form, cadence table and calendar counts; /x/social/schedule redirects with the cap message', async () => {
  const s = await signup();
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 11) + '15:00';
  const post = (payload) => browserRequest(app, { method: 'POST', url: '/x/social/schedule', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), ...payload } });
  let res = await post({ channel: 'instagram', body: 'A new roof for a Richmond family this week.', media_url: 'https://cdn.example.com/a.jpg', scheduled_at: tomorrow });
  assert.match(res.headers.location, /scheduled=scheduled/);
  res = await post({ channel: 'instagram', body: 'Another different post about gutters and downspouts.', media_url: 'https://cdn.example.com/b.jpg', scheduled_at: tomorrow });
  assert.match(decodeURIComponent(res.headers.location), /safe cadence is 1\/day \(SPL-C2\)/);
  res = await post({ channel: 'fb_group', body: 'Group post without a photo.', scheduled_at: tomorrow });
  assert.match(res.headers.location, /qa=.*SPL-F1/);
  const page = await app.inject({ method: 'GET', url: `/social/poster?project=${s.project.id}&scheduled=scheduled`, headers: { cookie: s.cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /action="\/x\/social\/schedule"/);
  assert.match(page.body, /Facebook group \(needs an image\)/);
  assert.match(page.body, /Cadence caps/);
  assert.match(page.body, /instagram 1\/1/);
  assert.match(page.body, /SPL-C4/);
  assert.match(page.body, /Publish gate/);
  const other = await browserRequest(app, { method: 'POST', url: '/x/social/schedule', headers: { cookie: s.cookie }, payload: { project: '99999', body: 'x' } });
  assert.equal(other.statusCode, 404);
});

// ---------- reports ----------
test('nextRunFor: weekly is +7 days, monthly is the same day next month clamped to month end', () => {
  const from = new Date('2026-01-31T10:00:00Z');
  assert.equal(reports.nextRunFor('weekly', from).toISOString(), '2026-02-07T10:00:00.000Z');
  assert.equal(reports.nextRunFor('monthly', from).toISOString(), '2026-02-28T10:00:00.000Z');
  assert.equal(reports.nextRunFor('monthly', new Date('2026-12-15T00:00:00Z')).toISOString(), '2027-01-15T00:00:00.000Z');
  assert.equal(reports.nextRunFor('none', from), null);
});

test('templates: Monthly SEO, Portfolio audit and GBP audit are offered; portfolio audit is a selectable widget', async () => {
  const keys = reports.TEMPLATES.map((t) => t.key);
  for (const k of ['monthly-seo', 'portfolio-audit', 'gbp-audit']) assert.ok(keys.includes(k), k);
  assert.ok(reports.widgetCatalogue().some((w) => w.key === 'reports/portfolio-audit'));
  assert.ok(reports.widgetCatalogue().some((w) => w.key === 'local/gbp-audit'));
});

test('report: monthly schedule, CSV + PDF export, public read-only CSV, rotating the link kills the old one, SMTP-gated send', async () => {
  const s = await signup();
  let res = await browserRequest(app, { method: 'POST', url: '/x/reports/new', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), name: 'Portfolio and GBP', widgets: ['reports/portfolio-audit', 'local/gbp-audit', 'ai/visibility'], schedule: 'monthly', recipient: 'client@example.com' } });
  assert.equal(res.statusCode, 302);
  const report = { ...(await one('SELECT * FROM reports')), share_token: null };
  assert.equal(report.schedule, 'monthly');
  assert.equal(report.share_token, null, 'a new report has no live link (migration 253)');
  report.share_token = await reportLink(app, s.cookie, report.id);
  assert.equal(report.share_token.length, 48);
  const job = await one('SELECT * FROM jobs WHERE type = "report_email"');
  const gap = new Date(job.run_after).getTime() - Date.now();
  assert.ok(gap > 27 * 86400000 && gap < 32 * 86400000, `monthly gap ${gap / 86400000} days`);

  // widgets render through the registry (owner context for the internal workspace only)
  const data = await reports.renderReport(report);
  assert.equal(data.widgets.length, 3);
  const csv = reports.reportCsv(data);
  assert.match(csv, /^Report,Portfolio and GBP/);

  res = await app.inject({ method: 'GET', url: `/reports/export/${report.id}`, headers: { cookie: s.cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  assert.match(res.headers['content-disposition'], /report-\d+\.csv/);
  res = await app.inject({ method: 'GET', url: `/reports/export/${report.id}?format=pdf`, headers: { cookie: s.cookie } });
  // SEO lane S4: a real server-made PDF now, no redirect to the browser print view (and no share token in a redirect).
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /application\/pdf/);
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  // public, no cookie
  res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}/csv` });
  assert.equal(res.statusCode, 200);
  res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` });
  assert.match(res.body, new RegExp(`/reports/share/${report.share_token}/pdf`)); // server PDF link (lane S4); Print stays for the browser
  assert.match(res.body, new RegExp(`/reports/share/${report.share_token}/csv`));
  assert.match(res.body, /print=1/);
  // export is workspace-scoped
  const other = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Other' } });
  res = await app.inject({ method: 'GET', url: `/reports/export/${report.id}`, headers: { cookie: cookieFrom(other) } });
  assert.equal(res.statusCode, 404);

  // rotate: old token dies, new one works
  const rotated = { share_token: await reportLink(app, s.cookie, report.id) };
  assert.notEqual(rotated.share_token, report.share_token);
  assert.equal((await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/reports/share/${rotated.share_token}` })).statusCode, 200);

  // cadence change re-queues; SMTP missing => the schedule page is a needs card and the job records why, still re-queues
  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/cadence`, headers: { cookie: s.cookie }, payload: { schedule: 'weekly', recipient: 'c@example.com' } });
  assert.equal(res.statusCode, 302);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email" AND state = "queued"')).n), 1);
  const sched = await app.inject({ method: 'GET', url: '/reports/schedules', headers: { cookie: s.cookie } });
  assert.match(sched.body, /SMTP_HOST/);
  assert.match(sched.body, /value="monthly"/);
  await q('UPDATE jobs SET run_after = NOW() WHERE type = "report_email"');
  await tick();
  const after = await one('SELECT state, payload, run_after FROM jobs WHERE type = "report_email"');
  assert.equal(after.state, 'queued');
  assert.match(JSON.stringify(after.payload), /needs SMTP/);
  assert.ok(new Date(after.run_after).getTime() > Date.now() + 6 * 86400000);
  // monthly report emails through an injected mailer when SMTP exists
  const sent = [];
  reportJob.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  try {
    await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/cadence`, headers: { cookie: s.cookie }, payload: { schedule: 'monthly', recipient: 'c@example.com' } });
    await q('UPDATE jobs SET run_after = NOW() WHERE type = "report_email"');
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'c@example.com');
    const nxt = await one('SELECT run_after FROM jobs WHERE type = "report_email" AND state = "queued"');
    assert.ok(new Date(nxt.run_after).getTime() > Date.now() + 27 * 86400000);
  } finally { reportJob.deps.mail = undefined; }
});
