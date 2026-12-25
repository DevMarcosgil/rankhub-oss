// SEO > Search Opportunities and Traffic > GA4 measurement health, through their handlers, with Google faked at fetch.
// Flags on for this file only (each test file is its own process). $0, no network. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.SEO_OPPORTUNITIES = '1';
process.env.SEO_GA4_HEALTH = '1';
process.env.GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'csecret';

const ok = await dbAvailable();
const { q } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const google = await import('../src/integrations/google.js');
const { cacheClear } = await import('../src/engines/seo-view-cache.js');

const realFetch = globalThis.fetch;
const realError = console.error;
before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); cacheClear(); console.error = () => {}; });
after(async () => { globalThis.fetch = realFetch; console.error = realError; const { closePool } = await import('../src/db.js'); await closePool(); });

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

// Fake Google. state.gsc = Search Console rows; state.ga4Pages / sources / recent = runReport answers;
// state.streams / keyEvents / enhanced = Admin API answers; state.adminStatus = every Admin call fails with this status;
// state.gscStatus / state.ga4PagesStatus fail those calls with a Google-style error body that must never reach a page.
function fakeGoogle(state) {
  state.calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    state.calls.push({ url: u, body, method: opts.method || 'GET' });
    if (u.includes('searchAnalytics/query')) return state.gscStatus ? json({ error: { message: 'SECRET-GSC-DETAIL' } }, state.gscStatus) : json({ rows: state.gsc || [] });
    if (u.includes('analyticsdata')) {
      const dims = (body.dimensions || []).map((d) => d.name);
      if (dims.includes('hostName')) return state.ga4PagesStatus ? json({ error: { message: 'SECRET-GA4-DETAIL' } }, state.ga4PagesStatus) : json(report(['hostName', 'landingPage'], ['sessions', 'engagedSessions', 'keyEvents', 'engagementRate', 'sessionKeyEventRate'], state.ga4Pages || []));
      if (dims.includes('sessionSourceMedium')) return json(report(['sessionSourceMedium'], ['sessions'], state.sources || [], state.sourcesRowCount));
      return json(state.recent);
    }
    if (u.includes('analyticsadmin')) {
      if (state.adminStatus) return json({ error: { message: 'SECRET-ADMIN-DETAIL' } }, state.adminStatus);
      if (u.includes('/enhancedMeasurementSettings')) return json(state.enhanced || { streamEnabled: true, siteSearchEnabled: true });
      if (u.includes('/keyEvents')) return json({ keyEvents: state.keyEvents ?? [{ eventName: 'generate_lead' }] });
      if (u.includes('/dataStreams')) {
        const pid = u.match(/properties\/(\d+)\//)[1];
        return json({ dataStreams: state.streams ?? [{ name: `properties/${pid}/dataStreams/9`, type: 'WEB_DATA_STREAM', displayName: 'site', webStreamData: { measurementId: 'G-ABC', defaultUri: 'https://acmeroofing.example' } }] });
      }
    }
    return json({ error: { message: `unrouted ${u}` } }, 404);
  };
}

// GA4 runReport body: dimensionHeaders, metricHeaders, rows of dimensionValues + metricValues (strings).
// A row may carry omit: [metricName] to leave that metric out of the answer, as GA4 can.
function report(dims, mets, rows, rowCount) {
  return {
    dimensionHeaders: dims.map((name) => ({ name })),
    metricHeaders: mets.map((name) => ({ name })),
    rows: rows.map((r) => ({
      dimensionValues: dims.map((d) => ({ value: String(r[d]) })),
      metricValues: mets.map((m) => (r.omit?.includes(m) ? {} : { value: String(r[m] ?? 0) })),
    })),
    rowCount: rowCount ?? rows.length,
  };
}

async function seed({ propertyId = '777', siteUrl = 'sc-domain:acmeroofing.example', secondProject = null } = {}) {
  const tag = Math.random().toString(36).slice(2, 10);
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", ?, "pro")', [`w-so-${tag}`]);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [ws.insertId]);
  const workspace = { id: ws.insertId, plan: 'pro' };
  const project = { id: pr.insertId, workspace_id: ws.insertId, name: 'CRR', domain: 'acmeroofing.example', location_code: 2840 };
  await google.saveConnector(workspace.id, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000 });
  await google.selectTargets(workspace.id, { propertyId, siteUrl, projectId: project.id });
  let other = null;
  if (secondProject) {
    const p2 = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Other", "other.com", 2840)', [ws.insertId]);
    await google.selectTargets(workspace.id, { propertyId: secondProject.propertyId, siteUrl: secondProject.siteUrl, projectId: p2.insertId });
    other = { id: p2.insertId, workspace_id: ws.insertId, name: 'Other', domain: 'other.com', location_code: 2840 };
  }
  const ws2 = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W2", ?, "pro")', [`w-so2-${tag}`]);
  return { workspace, project, other, otherWorkspace: { id: ws2.insertId, plan: 'pro' } };
}

// Three matched pages (roof-repair, metal-roofing, services), one unmatched page (gutters), and the homepage (position 1.4, not a candidate).
const GSC_ROWS = [
  { keys: ['https://www.acmeroofing.example/roof-repair/'], clicks: 12, impressions: 500, ctr: 0.024, position: 6.2 },
  { keys: ['https://www.acmeroofing.example/metal-roofing'], clicks: 2, impressions: 80, ctr: 0.025, position: 11 },
  { keys: ['https://www.acmeroofing.example/services'], clicks: 3, impressions: 150, ctr: 0.02, position: 9 },
  { keys: ['https://www.acmeroofing.example/gutters'], clicks: 0, impressions: 40, ctr: 0, position: 15 },
  { keys: ['https://www.acmeroofing.example/'], clicks: 50, impressions: 900, ctr: 0.05, position: 1.4 },
];
const GA4_PAGES = [
  { hostName: 'www.acmeroofing.example', landingPage: '/roof-repair/', sessions: 60, engagedSessions: 40, keyEvents: 5, engagementRate: 0.66, sessionKeyEventRate: 0.09 },
  { hostName: 'www.acmeroofing.example', landingPage: '/metal-roofing', sessions: 8, engagedSessions: 2, keyEvents: 0, engagementRate: 0.25, sessionKeyEventRate: 0 },
  { hostName: 'www.acmeroofing.example', landingPage: '/services', sessions: 15, engagedSessions: 9, keyEvents: 1, engagementRate: 0.6, sessionKeyEventRate: 0.05 },
];
const SO = () => getTool('seo/search-opportunities').handler;
const HG = () => getTool('traffic/ga4-health').handler;

test('Search Opportunities: scored and partial rows, the three parts, and the real numbers', async () => {
  const { workspace, project } = await seed();
  const state = { gsc: GSC_ROWS, ga4Pages: GA4_PAGES };
  fakeGoogle(state);
  const r = await SO()({ workspace, project, input: {} });
  assert.equal(r.state, 'ok');
  const t = r.tables[0];
  const roof = t.rows.find((x) => x.page === 'www.acmeroofing.example/roof-repair');
  assert.equal(roof.status, 'scored');
  assert.equal(typeof roof.score, 'number');
  assert.equal(roof.impressions, 500);
  assert.equal(roof.sessions, 60);
  const gutters = t.rows.find((x) => x.page === 'www.acmeroofing.example/gutters');
  assert.equal(gutters.score, null);
  assert.match(gutters.status, /^partial: no GA4 match/);
  assert.equal(t.rows.some((x) => x.page === 'www.acmeroofing.example/'), false, 'position 1.4 is outside 4 to 20');
  assert.equal(r.kpis.find((k) => k.label === 'Partial rows').value, 1);
  const gscCall = state.calls.find((c) => c.url.includes('searchAnalytics'));
  assert.match(gscCall.url, /sc-domain%3Acentralroofrepair\.com/);
  assert.deepEqual(gscCall.body.dimensions, ['page']);
  const ga4Call = state.calls.find((c) => c.body?.dimensions?.some((d) => d.name === 'hostName'));
  assert.match(ga4Call.url, /properties\/777:runReport/);
  assert.equal(ga4Call.body.dimensionFilter.filter.stringFilter.value, 'Organic Search');
});

test('Search Opportunities: two matched pages give no score, and the row says too few pages', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({ gsc: GSC_ROWS, ga4Pages: GA4_PAGES.slice(0, 2) });
  const r = await SO()({ workspace, project, input: {} });
  const roof = r.tables[0].rows.find((x) => x.page.endsWith('/roof-repair'));
  assert.equal(roof.score, null);
  assert.match(roof.status, /too few pages to rank/);
  assert.equal(roof.impressions, 500, 'the real number still shows');
});

test('Search Opportunities: a null impression count or a metric GA4 left out is partial, never a zero in the pool', async () => {
  const { workspace, project } = await seed();
  const gsc = [GSC_ROWS[0], { ...GSC_ROWS[1], impressions: undefined }, GSC_ROWS[2]];
  const ga4 = [GA4_PAGES[0], GA4_PAGES[1], { ...GA4_PAGES[2], omit: ['sessionKeyEventRate'] }];
  fakeGoogle({ gsc, ga4Pages: ga4 });
  const r = await SO()({ workspace, project, input: {} });
  const rows = r.tables[0].rows;
  const metal = rows.find((x) => x.page.endsWith('/metal-roofing'));
  assert.equal(metal.score, null);
  assert.match(metal.status, /impressions missing/);
  assert.equal(metal.demand, null);
  const services = rows.find((x) => x.page.endsWith('/services'));
  assert.equal(services.score, null);
  assert.match(services.status, /key-event rate missing/);
  assert.equal(services.keyEventRate, null, 'an absent metric shows as missing, not 0%');
  const roof = rows.find((x) => x.page.endsWith('/roof-repair'));
  assert.equal(roof.demand, 1, 'the demand pool holds only real impression counts: roof-repair (500) outranks services (150)');
});

test('Search Opportunities: a workspace with no Google connection shows needs, with no call and no number', async () => {
  const { project, otherWorkspace } = await seed();
  const state = { gsc: GSC_ROWS, ga4Pages: GA4_PAGES };
  fakeGoogle(state);
  const r = await SO()({ workspace: otherWorkspace, project: { ...project, workspace_id: otherWorkspace.id }, input: {} });
  assert.equal(r.state, 'needs');
  assert.equal(r.tables, undefined);
  assert.equal(state.calls.length, 0);
});

test('Search Opportunities: a second project in the same workspace reads only its own property and site', async () => {
  const { workspace, other } = await seed({ secondProject: { propertyId: '888', siteUrl: 'sc-domain:other.com' } });
  const state = { gsc: [], ga4Pages: [] };
  fakeGoogle(state);
  await SO()({ workspace, project: other, input: {} });
  const urls = state.calls.map((c) => c.url).join('\n');
  assert.match(urls, /properties\/888:runReport/);
  assert.match(urls, /sc-domain%3Aother\.com/);
  assert.doesNotMatch(urls, /properties\/777/);
  assert.doesNotMatch(urls, /Acme Roofing/);
});

test('Search Opportunities: a Google error shows a fixed short text, never the Google detail; the detail is logged server-side', async () => {
  const { workspace, project } = await seed();
  const logged = [];
  console.error = (...a) => logged.push(a.join(' '));
  fakeGoogle({ gsc: GSC_ROWS, ga4Pages: GA4_PAGES, ga4PagesStatus: 403 });
  const r = await SO()({ workspace, project, input: {} });
  assert.equal(r.state, 'error');
  assert.match(r.message, /GA4: permission missing or the API is not enabled/);
  assert.match(r.message, /No score is shown from one source alone/);
  assert.doesNotMatch(r.message, /SECRET|403|Google API/);
  assert.ok(logged.some((l) => l.includes('SECRET-GA4-DETAIL')), 'detail is in the server log');
  fakeGoogle({ gsc: GSC_ROWS, gscStatus: 429, ga4Pages: GA4_PAGES });
  const r2 = await SO()({ workspace, project, input: {} });
  assert.match(r2.message, /Search Console: Google quota reached/);
  assert.doesNotMatch(r2.message, /SECRET/);
});

test('Search Opportunities: limit must be 1 to 100', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({});
  const r = await SO()({ workspace, project, input: { limit: 500 } });
  assert.equal(r.state, 'error');
});

test('Search Opportunities: the result is cached 15 minutes per project; a refresh is allowed once a minute', async () => {
  const { workspace, project } = await seed();
  const state = { gsc: GSC_ROWS, ga4Pages: GA4_PAGES };
  fakeGoogle(state);
  const first = await SO()({ workspace, project, input: {} });
  const callsAfterFirst = state.calls.length;
  assert.equal(first.source.cached, false);
  const second = await SO()({ workspace, project, input: {} });
  assert.equal(state.calls.length, callsAfterFirst, 'no Google call on a cached view');
  assert.equal(second.source.cached, true);
  const refreshed = await SO()({ workspace, project, input: { refresh: '1' } });
  assert.ok(state.calls.length > callsAfterFirst, 'the first refresh within a minute goes to Google');
  assert.equal(refreshed.source.cached, false);
  const callsAfterRefresh = state.calls.length;
  const limited = await SO()({ workspace, project, input: { refresh: '1' } });
  assert.equal(state.calls.length, callsAfterRefresh, 'a second refresh in the same minute is refused and serves the cache');
  assert.equal(limited.source.cached, true);
});

test('Search Opportunities: the cache is per project: a second project never sees the first project view', async () => {
  const { workspace, project, other } = await seed({ secondProject: { propertyId: '888', siteUrl: 'sc-domain:other.com' } });
  fakeGoogle({ gsc: GSC_ROWS, ga4Pages: GA4_PAGES });
  await SO()({ workspace, project, input: {} });
  const state2 = { gsc: [], ga4Pages: [] };
  fakeGoogle(state2);
  const r = await SO()({ workspace, project: other, input: {} });
  assert.equal(r.source.cached, false);
  assert.ok(state2.calls.length > 0);
});

test('GA4 measurement health: a healthy property passes; every check carries its measured value', async () => {
  const { workspace, project } = await seed();
  const state = {
    recent: report([], ['sessions'], [{ sessions: 42 }]),
    sources: [{ sessionSourceMedium: 'google / organic', sessions: 800 }, { sessionSourceMedium: 'bing / organic', sessions: 100 }],
  };
  fakeGoogle(state);
  const r = await HG()({ workspace, project, input: {} });
  assert.equal(r.state, 'ok');
  assert.equal(r.verdict.label, 'All checks pass');
  const rows = r.tables[0].rows;
  assert.equal(rows.find((x) => x.check === 'Data arriving (last 3 days)').measured, '42 sessions in the last 3 days');
  assert.equal(rows.find((x) => x.check === 'Key events configured').result, 'pass');
  assert.match(rows.find((x) => x.check === 'Web data stream').measured, /G-ABC/);
  const arrivalCall = state.calls.find((c) => c.body?.dateRanges?.[0]?.startDate === '3daysAgo');
  assert.ok(arrivalCall, 'arrival is read over 3 days');
});

test('GA4 measurement health: an Admin API denial shows a fixed text, never the Google detail, and never pass', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({ adminStatus: 403, recent: report([], ['sessions'], [{ sessions: 3 }]), sources: [] });
  const r = await HG()({ workspace, project, input: {} });
  const rows = r.tables[0].rows;
  assert.equal(rows.find((x) => x.check === 'Web data stream').result, 'warn');
  assert.equal(rows.find((x) => x.check === 'Web data stream').measured, 'could not read: permission missing or the API is not enabled');
  assert.equal(rows.find((x) => x.check === 'Key events configured').result, 'warn');
  assert.doesNotMatch(JSON.stringify(r), /SECRET|403/);
  assert.match(r.tables[0].note, /Some reads failed/);
  assert.equal(r.verdict.tone, 'warn');
});

test('GA4 measurement health: zero key events on a readable property is fail', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({ keyEvents: [], recent: report([], ['sessions'], [{ sessions: 3 }]), sources: [] });
  const r = await HG()({ workspace, project, input: {} });
  assert.equal(r.tables[0].rows.find((x) => x.check === 'Key events configured').result, 'fail');
  assert.equal(r.verdict.tone, 'bad');
});

test('GA4 measurement health: a truncated source report leaves the four source checks not judged, with the reason', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({
    recent: report([], ['sessions'], [{ sessions: 3 }]),
    sources: [{ sessionSourceMedium: 'google / organic', sessions: 100 }],
    sourcesRowCount: 14000,
  });
  const r = await HG()({ workspace, project, input: {} });
  const rows = r.tables[0].rows;
  for (const name of ['Self-referrals (own domain)', 'Local or private referrers', '(not set) source share', 'Source/medium case variants']) {
    const row = rows.find((x) => x.check === name);
    assert.equal(row.result, 'warn', name);
    assert.equal(row.measured, 'incomplete data, not judged (truncated: 1 of 14000 rows read)', name);
  }
  assert.match(r.tables[0].note, /truncated \(1 of 14000 rows\)/);
  assert.notEqual(r.verdict.label, 'All checks pass');
});

test('GA4 measurement health: a failed source read says so in the note, and the source checks are not judged', async () => {
  const { workspace, project } = await seed();
  fakeGoogle({ recent: report([], ['sessions'], [{ sessions: 3 }]), sources: [] });
  // Make the source report fail only.
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (String(url).includes('analyticsdata') && JSON.parse(opts.body).dimensions?.some((d) => d.name === 'sessionSourceMedium') ? json({ error: { message: 'SECRET-SRC' } }, 500) : real(url, opts));
  const r = await HG()({ workspace, project, input: {} });
  const row = r.tables[0].rows.find((x) => x.check === '(not set) source share');
  assert.equal(row.measured, 'incomplete data, not judged (read failed: Google did not answer; try again later)');
  assert.match(r.tables[0].note, /could not be read \(Google did not answer; try again later\)/);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

test('GA4 measurement health: read-only calls, only the second project property, and cached on repeat', async () => {
  const { workspace, other } = await seed({ secondProject: { propertyId: '888', siteUrl: 'sc-domain:other.com' } });
  const state = { recent: report([], ['sessions'], []), sources: [] };
  fakeGoogle(state);
  await HG()({ workspace, project: other, input: {} });
  assert.ok(state.calls.length > 0);
  for (const c of state.calls) {
    if (c.url.includes('analyticsadmin')) assert.equal(c.method, 'GET', c.url);
    else assert.equal(c.method, 'POST', c.url);
    assert.doesNotMatch(c.url, /batchUpdate|:create|:delete|mutate/, c.url);
  }
  assert.ok(state.calls.every((c) => !c.url.includes('properties/777')), 'no call to the first project property');
  assert.ok(state.calls.some((c) => c.url.includes('properties/888/dataStreams')));
  const n = state.calls.length;
  const again = await HG()({ workspace, project: other, input: {} });
  assert.equal(state.calls.length, n);
  assert.equal(again.source.cached, true);
});
