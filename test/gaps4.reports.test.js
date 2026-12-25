import { browserRequest } from './helpers.js';
// Lane 4: report share snapshots (G110), report-wide Compare to (G106), GoHighLevel CRM widget (G109).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, cookieFrom, reportLink } from './helpers.js';

delete process.env.SMTP_HOST;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const reports = await import('../src/tools/reports.js');
const ghlCrm = await import('../src/integrations/ghl-crm.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup({ internal = true } = {}) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'l4@example.com', password: 'longenough123', name: 'L4', workspace: 'L4 Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  if (internal) await q('UPDATE workspaces SET plan = "internal"');
  return { cookie, project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces') };
}

test('G110: a public share link never renders owner-only widgets live; it reads the owner snapshot for the current token', async () => {
  const s = await signup();
  await browserRequest(app, { method: 'POST', url: '/x/reports/new', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), name: 'Owner report', widgets: ['reports/portfolio-audit', 'ai/visibility'] } });
  const firstToken = await reportLink(app, s.cookie, (await one('SELECT id FROM reports')).id);
  let report = { ...(await one('SELECT * FROM reports')), share_token: firstToken };

  // before any snapshot: needs card, and the live handler output is absent
  let res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /None is stored yet/);
  assert.doesNotMatch(res.body, /Portfolio audit \(\d+ sites\)/);
  // the owner renders live
  const live = await reports.renderReport(report, { as: 'owner' });
  assert.match(live.widgets[0].vm.tables[0].title, /Portfolio audit \(\d+ sites\)/);

  // the owner opening My Reports stores the snapshot for this token
  res = await app.inject({ method: 'GET', url: '/reports/my-reports', headers: { cookie: s.cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /refresh share snapshot/);
  const snap = await one('SELECT * FROM report_snapshots');
  assert.equal(snap.token_hash, crypto.createHash('sha256').update(report.share_token).digest('hex'));
  const stored = typeof snap.widgets === 'string' ? JSON.parse(snap.widgets) : snap.widgets;
  assert.deepEqual(Object.keys(stored), ['reports/portfolio-audit'], 'only owner-only widgets are stored');
  res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` });
  assert.match(res.body, /Portfolio audit \(\d+ sites\)/);
  assert.doesNotMatch(res.body, /None is stored yet/);
  const pub = await reports.renderReport(report);
  assert.ok(pub.snapshotAt);
  assert.equal(pub.widgets[1].vm.snapshotAt, undefined, 'ordinary widgets still render live');

  // rotating the link orphans the snapshot; the refresh button stores a new one
  const rotatedToken = await reportLink(app, s.cookie, report.id);
  report = { ...(await one('SELECT * FROM reports')), share_token: rotatedToken };
  res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` });
  assert.match(res.body, /None is stored yet/);
  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/snapshot`, headers: { cookie: s.cookie } });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /snapshot=\d+/);
  res = await app.inject({ method: 'GET', url: `/reports/share/${report.share_token}` });
  assert.match(res.body, /owner snapshot/);

  // another workspace cannot snapshot it
  const other = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'x@example.com', password: 'longenough123', name: 'X', workspace: 'X' } });
  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/snapshot`, headers: { cookie: cookieFrom(other) } });
  assert.equal(res.statusCode, 404);
});

test('G106: compare periods are computed from stored history only and labelled; missing windows stay blank', async () => {
  const w = reports.periodWindows('previous', 30, new Date('2026-10-01T12:00:00Z'));
  assert.equal(w.previous.end.toISOString(), w.current.start.toISOString());
  const y = reports.periodWindows('year', 30, new Date('2026-10-01T12:00:00Z'));
  assert.equal(y.previous.start.toISOString().slice(0, 10), '2025-09-01');
  assert.equal(reports.periodDays('90d'), 90);

  const s = await signup({ internal: false });
  const kw = await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "roof repair richmond ky")', [s.project.id]);
  const kw2 = await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "tpo roofing")', [s.project.id]);
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  // this period: positions 4 and 12 (avg 8, 1 of 2 in top 10); previous period: 9 and 15 (avg 12, 1 of 2)
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position) VALUES (?, ?, ?, "a", 4), (?, ?, ?, "b", 12), (?, ?, ?, "a", 9), (?, ?, ?, "b", 15)', [s.project.id, day(3), kw.insertId, s.project.id, day(3), kw2.insertId, s.project.id, day(40), kw.insertId, s.project.id, day(40), kw2.insertId]);
  await browserRequest(app, { method: 'POST', url: '/x/reports/new', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), name: 'Compare report', widgets: ['seo/position-tracking', 'ai/visibility', 'traffic/audience-overlap'] } });
  let report = await one('SELECT * FROM reports');
  assert.equal(report.compare_to, 'none');
  let data = await reports.renderReport(report);
  assert.equal(data.widgets[0].vm.compare, undefined, 'no comparison until one is chosen');

  let res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/compare`, headers: { cookie: s.cookie }, payload: { compare_to: 'previous' } });
  assert.equal(res.statusCode, 302);
  report = await one('SELECT * FROM reports');
  assert.equal(report.compare_to, 'previous');
  data = await reports.renderReport(report);
  const pt = data.widgets.find((x) => x.key === 'seo/position-tracking').vm.compare;
  const avg = pt.rows.find((r) => /Average position/.test(r.metric));
  assert.equal(avg.current, 8);
  assert.equal(avg.previous, 12);
  assert.equal(avg.change, -4);
  assert.equal(avg.better, 'better', 'a lower average position is better');
  assert.equal(pt.rows.find((r) => /top 10/.test(r.metric)).current, 50);
  const ai = data.widgets.find((x) => x.key === 'ai/visibility').vm.compare;
  assert.ok(ai.rows.every((r) => r.current == null && r.previous == null && r.change == null));
  assert.match(ai.note, /No stored history/);
  assert.equal(data.widgets.find((x) => x.key === 'traffic/audience-overlap').vm.compare, undefined, 'widgets without stored history get no comparison');

  const cmpTok = await reportLink(app, s.cookie, report.id);
  res = await app.inject({ method: 'GET', url: `/reports/share/${cmpTok}` });
  assert.match(res.body, /Compared to the previous 30 days/);
  assert.match(res.body, /Average position \(ranked checks\)/);
  const csv = reports.reportCsv(data);
  assert.match(csv, /Average position \(ranked checks\),8,12,-4/);
  assert.match(reports.summaryInput(data.widgets), /Average position \(ranked checks\) 8 vs 12/);

  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/compare`, headers: { cookie: s.cookie }, payload: { compare_to: 'bogus' } });
  assert.equal((await one('SELECT compare_to FROM reports')).compare_to, 'none');
});

test('G109: GoHighLevel pipeline widget is owner-only, needs GHL_PIT when missing, and aggregates stages read-only', async () => {
  const saved = { ...config.ghl };
  try {
    const s = await signup();
    const ws = s.workspace;
    const owner = { role: 'owner', id: 1 };
    let vm = await reports.ghlPipelineWidget({ user: owner, workspace: { ...ws, plan: 'pro' }, input: { date: '30d' } });
    assert.equal(vm.state, 'needs');
    config.ghl.pit = ''; config.ghl.locationId = '';
    vm = await reports.ghlPipelineWidget({ user: owner, workspace: ws, input: { date: '30d' } });
    assert.equal(vm.state, 'needs');
    assert.match(vm.needs.envVar, /GHL_PIT/);
    assert.ok(!vm.kpis);

    config.ghl.pit = 'pit-test'; config.ghl.locationId = 'loc1';
    const calls = [];
    const http = async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body });
      const json = (o) => ({ ok: true, json: async () => o });
      if (url.includes('/contacts/search')) return json(JSON.parse(opts.body).filters ? { contacts: [], total: 7 } : { contacts: [], total: 120 });
      if (url.includes('/opportunities/pipelines')) return json({ pipelines: [{ id: 'p1', name: 'Roofing', stages: [{ id: 's1', name: 'New lead' }, { id: 's2', name: 'Estimate sent' }] }] });
      if (url.includes('/opportunities/search')) return json({ opportunities: [{ pipelineStageId: 's1', status: 'open', monetaryValue: 1000 }, { pipelineStageId: 's2', status: 'open', monetaryValue: 8500 }, { pipelineStageId: 's2', status: 'won', monetaryValue: 9000 }, { pipelineStageId: 's1', status: 'lost' }], meta: { total: 4 } });
      throw new Error(`unexpected ${url}`);
    };
    const snap = await ghlCrm.crmSnapshot({ days: 30, http });
    assert.equal(snap.contacts, 120);
    assert.equal(snap.newContacts, 7);
    assert.equal(snap.open, 2);
    assert.equal(snap.openValue, 9500);
    assert.equal(snap.won, 1);
    assert.equal(snap.lost, 1);
    assert.equal(snap.stages.find((r) => r.stage === 'Estimate sent').value, 8500);
    assert.ok(calls.every((c) => c.method === 'GET' || c.url.endsWith('/contacts/search')), 'only reads');
    assert.ok(calls.every((c) => !/conversations|messages/.test(c.url)), 'never messages anyone');

    reports.deps.ghl = { isConfigured: () => true, needs: ghlCrm.needs, crmSnapshot: (o) => ghlCrm.crmSnapshot({ ...o, http }) };
    vm = await reports.ghlPipelineWidget({ user: owner, workspace: ws, input: { date: '30d' } });
    assert.equal(vm.state, 'ok');
    assert.equal(vm.kpis[0].value, 120);
    assert.equal(vm.kpis[3].value, '$9,500');
    assert.ok(reports.widgetCatalogue().some((w) => w.key === 'reports/ghl-pipeline'));
    // in a report: on the public link it is owner-only (snapshot), for the owner it renders live
    await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, share_token_hash) VALUES (?, ?, "CRM", ?, "tok-crm", SHA2("tok-crm", 256))', [ws.id, s.project.id, JSON.stringify(['reports/ghl-pipeline'])]);
    const report = await one('SELECT * FROM reports');
    const pub = await reports.renderReport(report);
    assert.equal(pub.widgets[0].vm.state, 'needs');
    assert.equal(pub.widgets[0].title, 'GoHighLevel contacts and pipeline');
    await reports.snapshotReport(report);
    const pub2 = await reports.renderReport(report);
    assert.equal(pub2.widgets[0].vm.kpis[0].value, 120);
  } finally {
    Object.assign(config.ghl, saved);
    reports.deps.ghl = undefined;
  }
});
