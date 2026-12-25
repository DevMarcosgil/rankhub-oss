process.env.GOTO_RESOLVE = 'on'; // goto lookups are opt-in (default off, PENDING-MARCOS #31); these tests use a fake fetch
// D-473: scripts/repair-goto-urls.mjs logic. Rows stored while Google wrapped results hold goto links in rank_runs.url
// and top10. The repair resolves them (fake fetch here), writes only with apply, respects the request cap, newest rows
// first, and leaves a link that does not resolve as it was. No network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { repairGotoRankRuns, repairArgs } = await import('../src/data/goto-repair.js');
const { clearGotoCache } = await import('../src/data/goto-links.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); clearGotoCache(); });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const link = (p) => `https://google.com/goto?url=${p}&gsessionid=old`;
const google = (map) => {
  const f = async (url) => {
    f.calls.push(new URL(url).searchParams.get('url'));
    const loc = map[new URL(url).searchParams.get('url')];
    return loc ? { status: 302, headers: new Headers({ location: loc }) } : { status: 200, headers: new Headers() };
  };
  f.calls = [];
  return f;
};

async function seed() {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-rep", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [w.insertId]);
  const add = (day, kwId, url, top10, features = {}) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, url, top10, serp_features, position) VALUES (?, ?, ?, "roof repair", ?, ?, ?, 3)', [p.insertId, day, kwId, url, JSON.stringify(top10), JSON.stringify(features)]);
  await add('2026-11-10', 1, link('OLD'), [{ rank: 1, domain: 'google.com', url: link('C1') }]);
  await add('2026-11-12', 1, link('OURS'), [{ rank: 1, domain: 'google.com', url: link('C1') }, { rank: 3, domain: 'google.com', url: link('OURS') }, { rank: 4, domain: 'legacyservices.example', url: 'https://legacyservices.example/' }], { local_pack: true });
  await add('2026-11-14', 1, 'https://acmeroofing.example/roof-repair/', [{ rank: 3, domain: 'acmeroofing.example', url: 'https://acmeroofing.example/roof-repair/' }]);
  return p.insertId;
}

const MAP = { OURS: 'https://acmeroofing.example/roof-repair/', C1: 'https://www.homeadvisor.com/c.KY.Richmond.Roofing.html' };

test('dry run resolves and reports but writes nothing', async () => {
  await seed();
  const g = google(MAP);
  const r = await repairGotoRankRuns({ fetchImpl: g });
  assert.equal(r.apply, false);
  assert.equal(r.rowsWithGoto, 2);
  assert.equal(r.rowsChanged, 2);
  assert.equal(r.rowsWritten, 0);
  const row = await one('SELECT url FROM rank_runs WHERE run_date = "2026-11-12"');
  assert.equal(row.url, link('OURS'));
});

test('apply writes the resolved page into url and top10; an unresolved link stays; the request cap holds, newest first', async () => {
  await seed();
  const g = google(MAP);
  const r = await repairGotoRankRuns({ apply: true, fetchImpl: g });
  assert.equal(r.rowsWritten, 2);
  assert.equal(r.failed, 1, 'OLD does not resolve');
  const newer = await one('SELECT url, top10, serp_features FROM rank_runs WHERE run_date = "2026-11-12"');
  assert.equal(newer.url, MAP.OURS);
  assert.equal(pj(newer.serp_features).url_exact, true);
  assert.equal(pj(newer.serp_features).local_pack, true, 'other features kept');
  const top = pj(newer.top10);
  assert.deepEqual(top[0], { rank: 1, domain: 'homeadvisor.com', url: MAP.C1 });
  assert.equal(top[1].url, MAP.OURS);
  assert.equal(top[1].domain, 'acmeroofing.example');
  assert.deepEqual(top[2], { rank: 4, domain: 'legacyservices.example', url: 'https://legacyservices.example/' });
  const older = await one('SELECT url, top10 FROM rank_runs WHERE run_date = "2026-11-10"');
  assert.equal(older.url, link('OLD'), 'a link that does not resolve is left as it was');
  assert.equal(pj(older.top10)[0].url, MAP.C1, 'C1 came from the in-process cache: no second request');
  assert.deepEqual(g.calls, ['OURS', 'C1', 'OLD']);

  await resetTables(); clearGotoCache();
  await seed();
  const g2 = google(MAP);
  const capped = await repairGotoRankRuns({ apply: true, limit: 1, fetchImpl: g2 });
  assert.equal(g2.calls.length, 1);
  assert.deepEqual(g2.calls, ['OURS'], 'the newest row goes first');
  assert.equal(capped.rowsNotTried, 1);
});

test('repairArgs: dry run by default, --apply, --limit and --project checked', () => {
  assert.deepEqual(repairArgs([]), { apply: false, limit: 200, projectId: null, countOnly: false });
  assert.deepEqual(repairArgs(['--apply', '--limit', '50', '--project', '3']), { apply: true, limit: 50, projectId: 3, countOnly: false });
  assert.deepEqual(repairArgs(['--count-only']), { apply: false, limit: 200, projectId: null, countOnly: true });
  assert.throws(() => repairArgs(['--count-only', '--apply']), /count-only/);
  assert.throws(() => repairArgs(['--limit', '0']), /limit/);
  assert.throws(() => repairArgs(['--everything']), /unknown argument/);
});

test('a row from before #491 (our hit read google.com, position NULL) gets its position and page back from the repaired top 10', async () => {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-pre", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [w.insertId]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, url, top10, serp_features, position) VALUES (?, "2026-11-05", 7, "roof repair", NULL, ?, ?, NULL)',
    [p.insertId, JSON.stringify([{ rank: 1, domain: 'google.com', url: link('YELP') }, { rank: 2, domain: 'google.com', url: link('OURS') }]), JSON.stringify({ local_pack: true })]);
  const r = await repairGotoRankRuns({ apply: true, fetchImpl: google({ YELP: 'https://www.yelp.com/search?x', OURS: 'https://acmeroofing.example/roof-repair-richmond-ky/' }) });
  assert.equal(r.positionsSet, 1);
  const row = await one('SELECT position, url, serp_features, top10 FROM rank_runs WHERE project_id = ?', [p.insertId]);
  assert.equal(row.position, 2);
  assert.equal(row.url, 'https://acmeroofing.example/roof-repair-richmond-ky/');
  assert.equal(pj(row.serp_features).url_exact, true);
  assert.equal(pj(row.serp_features).local_pack, true);
  assert.deepEqual(pj(row.top10).map((t) => t.domain), ['yelp.com', 'acmeroofing.example']);
});

test('requests are counted only when sent; GOTO_RESOLVE=off stops at once; --count-only sends and writes nothing', async () => {
  await seed();
  const g = google(MAP);
  const first = await repairGotoRankRuns({ fetchImpl: g });
  assert.equal(first.requests, g.calls.length, 'C1 twice: the second answer comes from the cache and is not a request');
  assert.equal(first.requests, 3);
  const counted = await repairGotoRankRuns({ countOnly: true, fetchImpl: g });
  assert.equal(counted.countOnly, true);
  assert.equal(counted.gotoLinks, 5, 'OLD + C1, then OURS + C1 + OURS');
  assert.equal(counted.requests, 0);
  assert.equal(g.calls.length, 3, 'count-only sent nothing');
  process.env.GOTO_RESOLVE = 'off';
  try {
    clearGotoCache();
    const off = await repairGotoRankRuns({ apply: true, fetchImpl: g });
    assert.match(off.stopped, /GOTO_RESOLVE is not on/);
    assert.equal(off.requests, 0);
    assert.equal(off.failed, 0, 'nothing reported as failed: nothing was tried');
    assert.equal(g.calls.length, 3);
  } finally { process.env.GOTO_RESOLVE = 'on'; }
  const row = await one('SELECT url FROM rank_runs WHERE run_date = "2026-11-12"');
  assert.equal(row.url, link('OURS'), 'nothing written');
});

test('apply does not write a row that no longer belongs to the selected project', async () => {
  const projectId = await seed();
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("Other", "other-repair", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Other", "other.example", 2840)', [w.insertId]);
  const row = await one('SELECT id FROM rank_runs WHERE project_id=? AND run_date="2026-11-12"', [projectId]);
  const fake = google(MAP); let moved = false;
  const fetchImpl = async url => {
    if (!moved) { moved = true; await q('UPDATE rank_runs SET project_id=? WHERE id=? AND project_id=?', [p.insertId, row.id, projectId]); }
    return fake(url);
  };
  const report = await repairGotoRankRuns({ apply: true, projectId, limit: 1, fetchImpl });
  const after = await one('SELECT url FROM rank_runs WHERE id=? AND project_id=?', [row.id, p.insertId]);
  assert.equal(after.url, link('OURS'));
  assert.equal(report.rowsWritten, 0, 'a skipped stale scope is not reported as a write');
});
