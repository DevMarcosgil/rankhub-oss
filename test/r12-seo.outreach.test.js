// r12 track 6, BQ-11: link-building outreach pipeline (stages + drafts only, never sent) on Competitor Backlinks, and the
// lost-link monitor: snapshots of our live linking domains after each verify pass raise /pr/alerts rows for lost links.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { lostLinkSnapshot } = await import('../src/jobs/backlink_engine.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function setup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r12out@example.com', password: 'longenough123', name: 'O', workspace: 'Out Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '1017874' } });
  const p = await one('SELECT id, workspace_id FROM projects LIMIT 1');
  return { b: createBrowser(app, { cookie }), p };
}
const link = (ws, target, domain, status) => q('INSERT INTO backlinks (workspace_id, target, source_url, url_hash, source_domain, status, origin, first_seen, last_seen, last_checked) VALUES (?, ?, ?, SHA2(?, 256), ?, ?, "test", NOW(), NOW(), NOW())', [ws, target, `https://${domain}/page`, `${target}|${domain}`, domain, status]);

test('outreach: add a prospect, move it through stages and save a draft, all by POST; a GET changes nothing; nothing is sent', async () => {
  const { b, p } = await setup();
  const path = `/seo/competitor-backlinks?view=outreach&project=${p.id}`;
  // a GET carrying the action does nothing
  await b.get(`${path}&o_action=add&o_domain=kyroofers.org`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM outreach_prospects')).n), 0, 'GET never writes');
  const add = await b.post(path, { o_action: 'add', o_domain: 'https://www.KYRoofers.org/members' });
  assert.equal(add.statusCode, 200, String(add.body).slice(0, 300));
  const pr = await one('SELECT * FROM outreach_prospects');
  assert.equal(pr.domain, 'kyroofers.org');
  assert.equal(pr.stage, 'new');
  await b.post(path, { o_action: 'add', o_domain: 'kyroofers.org' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM outreach_prospects')).n), 1, 'no duplicate');
  const bad = await b.post(path, { o_action: 'stage', o_id: String(pr.id), o_stage: 'sent' });
  assert.match(bad.body, /Stage must be one of/);
  await b.post(path, { o_action: 'stage', o_id: String(pr.id), o_stage: 'contacted' });
  assert.equal((await one('SELECT stage FROM outreach_prospects')).stage, 'contacted');
  await b.post(path, { o_action: 'draft', o_id: String(pr.id) });
  const d = await one('SELECT * FROM outreach_drafts');
  assert.match(d.subject, /kyroofers\.org/);
  assert.match(d.body, /Acme Roofing/);
  const vm = (await b.get(`${path}&format=json`)).json();
  assert.equal(vm.kpis.find((k) => k.label === 'Contacted').value, 1);
  assert.equal(vm.tables[0].rows[0].domain, 'kyroofers.org');
  assert.ok(vm.tables[0].rows[0].actions.some((a) => a.body?.o_stage === 'replied'), 'next stage offered');
  assert.equal(vm.tables[1].rows.length, 1, 'draft listed');
  // stage filter
  const onlyWon = (await b.get(`${path}&stage=won&format=json`)).json();
  assert.equal(onlyWon.tables[0].rows.length, 0);
  // the competitor page links to the pipeline
  const comp = (await b.get(`/seo/competitor-backlinks?project=${p.id}&format=json`)).json();
  assert.ok(comp.actions.some((a) => a.href.includes('view=outreach')));
  assert.deepEqual(outside, [], 'nothing fetched or sent');
});

test('outreach: "Links to them, not us" rows get an add-to-outreach button', async () => {
  const { b, p } = await setup();
  await q('INSERT INTO backlink_targets (workspace_id, project_id, domain, kind) VALUES (?, ?, "rival.com", "competitor")', [p.workspace_id, p.id]);
  await link(p.workspace_id, 'rival.com', 'kyroofers.org', 'live');
  const vm = (await b.get(`/seo/competitor-backlinks?project=${p.id}&c=rival.com&view=notus&format=json`)).json();
  const row = vm.tables[0].rows.find((r) => r.source_domain === 'kyroofers.org');
  assert.ok(row, JSON.stringify(vm.tables[0].rows));
  assert.deepEqual(row.actions[0].body.o_action, 'add');
  await b.post(`/seo/competitor-backlinks?project=${p.id}&c=rival.com&view=notus`, row.actions[0].body);
  assert.equal((await one('SELECT domain FROM outreach_prospects')).domain, 'kyroofers.org');
});

test('lost-link monitor: a domain live at the last snapshot and gone now raises a /pr/alerts row', async () => {
  const { b, p } = await setup();
  const ws = p.workspace_id;
  await link(ws, 'acmeroofing.example', 'kyroofers.org', 'live');
  await link(ws, 'acmeroofing.example', 'richmondchamber.com', 'live');
  const s1 = await lostLinkSnapshot(ws, 'acmeroofing.example');
  assert.equal(s1.previousId, null);
  assert.deepEqual(s1.lost, []);
  await q('UPDATE backlinks SET status = "lost" WHERE source_domain = "richmondchamber.com"');
  const s2 = await lostLinkSnapshot(ws, 'acmeroofing.example');
  assert.deepEqual(s2.lost, ['richmondchamber.com']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM link_alerts')).n), 1);
  const s3 = await lostLinkSnapshot(ws, 'acmeroofing.example');
  assert.deepEqual(s3.lost, [], 'a lost domain alerts once');
  assert.equal(await lostLinkSnapshot(ws, 'notourproject.com'), null, 'only our project domains are snapshotted');
  const vm = (await b.get(`/pr/alerts?project=${p.id}&format=json`)).json();
  const lost = vm.tables.find((t) => t.title.startsWith('Lost backlinks'));
  assert.equal(lost.rows.filter((r) => r.domain === 'richmondchamber.com').length, 1, 'listed once even though the Link Scraper row is also lost');
  // a monitor-only alert (no lost Link Scraper row left) still shows, sourced from the monitor
  await q('DELETE FROM backlinks WHERE source_domain = "richmondchamber.com"');
  const vm2 = (await b.get(`/pr/alerts?project=${p.id}&format=json`)).json();
  const row = vm2.tables.find((t) => t.title.startsWith('Lost backlinks')).rows.find((r) => r.domain === 'richmondchamber.com');
  assert.match(row.source, /Lost-link monitor \(snapshot #\d+ vs #\d+\)/);
});
