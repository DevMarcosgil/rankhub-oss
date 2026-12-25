// r11 Track E: BUG-040 (dashboard KPI severity + linked bottom row), BUG-041 (Simple setup step 3 keeps ?project=),
// BUG-068 (remove a Simple profile from a project). Real app, real routes, no DataForSEO call.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { severityFor, kpiHref } = await import('../src/tools/project-home.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner(mode = 'advanced') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r11seo@example.com', password: 'longenough123', name: 'S', workspace: 'Seo Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await q('UPDATE users SET ui_mode = ?', [mode]);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'first.example', name: 'First', location_code: '1017874' } });
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const projects = await q('SELECT id, domain FROM projects ORDER BY id');
  return { b: createBrowser(app, { cookie }), projects };
}

test('BUG-040: severityFor thresholds', () => {
  assert.equal(severityFor('visibility', '0%'), 'bad');
  assert.equal(severityFor('Visibility', '12.5%'), 'warn');
  assert.equal(severityFor('visibility', '31%'), 'good');
  assert.equal(severityFor('health', '64%'), 'bad');
  assert.equal(severityFor('Site audit', '80%'), 'warn');
  assert.equal(severityFor('health', '92%'), 'good');
  assert.equal(severityFor('keywords', 0), 'bad');
  assert.equal(severityFor('backlinks', 6), 'warn');
  assert.equal(severityFor('visibility', '—'), 'none', 'not measured is not an alert');
  assert.equal(severityFor('mentions', 0), 'none', 'no rule, no alert');
  assert.match(kpiHref('Visibility', { id: 7, domain: 'x.com' }), /position-tracking\?project=7/);
});

test('BUG-040: a failing dashboard is flagged and every bottom KPI links to its tool', async () => {
  const { b, projects } = await owner();
  const crr = projects[1];
  const kw = await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop")', [crr.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position) VALUES (?, CURDATE(), ?, "roof repair richmond ky", 1017874, "desktop", NULL)', [crr.id, kw.insertId]);
  await q('INSERT INTO crawls (project_id, state, health_score, finished_at) VALUES (?, "done", 58, NOW())', [crr.id]);
  const res = await b.get(`/seo/dashboard?project=${crr.id}`);
  assert.equal(res.statusCode, 200);
  const body = res.body;
  const section = body.slice(body.indexOf('<section class="kpis">'));
  assert.ok(section.length > 30, 'bottom KPI row rendered');
  assert.match(section, /class="kpi sev-bad"[^>]*>\s*<span class="label"><a href="\/seo\/position-tracking\?project=\d+"[^>]*>Visibility<\/a>/, 'visibility 0% flagged and linked');
  assert.match(section, /class="kpi sev-bad"[^>]*>\s*<span class="label"><a href="\/seo\/site-audit\?project=\d+"[^>]*>Site audit<\/a>/, 'health 58% flagged and linked');
  assert.match(section, /<a href="\/seo\/position-tracking\?project=\d+"[^>]*>Tracked keywords<\/a>/);
  assert.match(body, /class="pcard sev-bad"/, 'project strip card flagged');
  assert.match(body, /chip chip-bad">alert</);
});

test('BUG-041: Simple setup step 3 lands on that project, not the cookie project', async () => {
  const { b, projects } = await owner('simple');
  const crr = projects[1];
  await b.get(`/seo/dashboard?project=${projects[0].id}`); // cookie now points at the first project
  await b.post(`/simple/setup/1?project=${crr.id}`, { services: ['roof repair'], project: String(crr.id) });
  await b.post(`/simple/setup/2?project=${crr.id}`, { towns: ['Richmond'], project: String(crr.id) });
  const res = await b.post(`/simple/setup/3?project=${crr.id}`, { rivals: [''], project: String(crr.id) });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `/seo?project=${crr.id}`);
  assert.ok(await one('SELECT project_id FROM simple_profiles WHERE project_id = ?', [crr.id]));
});

test('BUG-068: a Simple profile can be removed (POST + confirm); keywords stay; a viewer cannot', async () => {
  const { b, projects } = await owner('simple');
  const crr = projects[1];
  await b.post(`/simple/setup/1?project=${crr.id}`, { services: ['roof repair'] });
  await b.post(`/simple/setup/2?project=${crr.id}`, { towns: ['Richmond'] });
  await b.post(`/simple/setup/3?project=${crr.id}`, { rivals: [''] });
  const kwBefore = Number((await one('SELECT COUNT(*) n FROM keywords WHERE project_id = ?', [crr.id])).n);
  assert.ok(kwBefore > 0);
  let res = await b.get(`/seo?project=${crr.id}`);
  assert.match(res.body, /action="\/simple\/profile\/remove\?project=\d+"/, 'remove action on the Simple home');
  res = await b.post(`/simple/profile/remove?project=${crr.id}`, {});
  assert.equal(res.statusCode, 400, 'confirmation required');
  assert.ok(await one('SELECT project_id FROM simple_profiles WHERE project_id = ?', [crr.id]));
  res = await b.post(`/simple/profile/remove?project=${crr.id}`, { confirm: '1' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `/simple/setup?step=1&project=${crr.id}&removed=1`);
  assert.equal(await one('SELECT project_id FROM simple_profiles WHERE project_id = ?', [crr.id]), null);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM keywords WHERE project_id = ?', [crr.id])).n), kwBefore, 'keywords stay');
  res = await b.get(res.headers.location);
  assert.match(res.body, /Simple setup removed/);
  // a viewer is refused by the security hook
  await b.post(`/simple/setup/1?project=${crr.id}`, { services: ['roof repair'] });
  await b.post(`/simple/setup/2?project=${crr.id}`, { towns: ['Richmond'] });
  await b.post(`/simple/setup/3?project=${crr.id}`, { rivals: [''] });
  await q('UPDATE users SET role = "viewer"');
  res = await b.post(`/simple/profile/remove?project=${crr.id}`, { confirm: '1' });
  assert.equal(res.statusCode, 403);
  assert.ok(await one('SELECT project_id FROM simple_profiles WHERE project_id = ?', [crr.id]));
});
