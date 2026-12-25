import { browserRequest } from './helpers.js';
// Lane 5: agent playbook. data/playbook.json covers every ia.js tool; /api/catalog and /api/playbook need auth
// (session or Bearer rh_ key); /apps/playbook renders the loop for the owner.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { allTools, findTool } = await import('../src/ia.js');

const playbook = JSON.parse(fs.readFileSync(new URL('../data/playbook.json', import.meta.url), 'utf8'));

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); });

async function signup(email = 'l5@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'L5', workspace: 'L5 Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"'); // Playbook contains private operator instructions.
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  return { cookie };
}

test('every ia.js tool has a complete playbook entry, and no entry names a tool that does not exist', () => {
  const keys = allTools().map((t) => `${t.toolkit}/${t.slug}`);
  assert.ok(keys.length >= 95, `ia.js has ${keys.length} tools`);
  for (const k of keys) {
    const e = playbook.tools[k];
    assert.ok(e, `no playbook entry for ${k}`);
    for (const f of ['purpose', 'question', 'decision', 'human', 'cadence', 'cost_class']) assert.ok(e[f] && !/TODO/.test(e[f]), `${k}.${f} missing`);
    assert.ok(e.agent?.how && e.agent?.json_url?.startsWith(`/${k}?format=json`), `${k}.agent`);
    assert.ok(Array.isArray(e.phases), `${k}.phases`);
    if (e.cost_class === 'none' || e.cost_class === 'ga4') assert.ok(e.blocker || e.dependencies.length, `${k}: blocked class without a blocker`);
  }
  for (const k of Object.keys(playbook.tools)) assert.ok(keys.includes(k), `stale entry ${k}`);
  // The coverage script agrees (exit 0 in check mode).
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/check-playbook.mjs', import.meta.url))], { stdio: 'pipe' }); // fileURLToPath: .pathname is /A:/... on Windows
});

test('loop: phases 0-6 in order, steps numbered 1..N, every step names real routes and the decision fields', () => {
  assert.deepEqual(playbook.loop.map((p) => p.phase), [0, 1, 2, 3, 4, 5, 6]);
  const steps = playbook.loop.flatMap((p) => p.steps);
  assert.equal(playbook.step_count, steps.length);
  steps.forEach((s, i) => {
    assert.equal(s.n, i + 1);
    for (const f of ['title', 'look_at', 'decision', 'rule', 'output', 'actor', 'cadence', 'cost']) assert.ok(s[f], `step ${s.id} lacks ${f}`);
    assert.ok(s.tools.length, `step ${s.id} has no tool`);
    for (const r of s.tools) {
      if (/^\/(settings|projects|api)\//.test(r)) continue;
      const [tk, slug] = r.replace(/^\//, '').split(/[/?]/);
      assert.ok(findTool(tk, slug), `step ${s.id}: ${r} is not an ia.js tool`);
    }
  });
  for (const f of playbook.recon_template.fields) assert.ok(f.field && f.tool && f.how);
  assert.deepEqual(Object.keys(playbook.swot_template.prompts), ['S', 'W', 'O', 'T']);
  assert.ok(playbook.rules.some((r) => /invent/i.test(r.rule)) && playbook.rules.some((r) => /profanity/i.test(r.rule)));
});

test('/api/catalog and /api/playbook: 401 without auth; session and Bearer rh_ key both work', async () => {
  for (const url of ['/api/catalog', '/api/playbook']) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 401, url);
    assert.equal(res.json().error, 'authentication_required');
  }
  const bad = await app.inject({ method: 'GET', url: '/api/catalog', headers: { authorization: 'Bearer rh_notarealkey' } });
  assert.equal(bad.statusCode, 401);

  const { cookie } = await signup();
  const cat = await app.inject({ method: 'GET', url: '/api/catalog', headers: { cookie } });
  assert.equal(cat.statusCode, 200);
  const body = cat.json();
  assert.ok(body.count >= 94 && body.tools.length === body.count);
  assert.ok(body.tools.every((t) => t.path && t.playbook), 'a tool without a playbook entry');
  assert.equal(body.phases.length, 7);
  const seoOnly = (await app.inject({ method: 'GET', url: '/api/catalog?toolkit=seo', headers: { cookie } })).json();
  assert.ok(seoOnly.tools.length > 10 && seoOnly.tools.every((t) => t.toolkit === 'seo'));
  const recon = (await app.inject({ method: 'GET', url: '/api/catalog?phase=1', headers: { cookie } })).json();
  assert.ok(recon.tools.some((t) => t.key === 'local/map-rank') && recon.tools.every((t) => t.playbook.phases.includes(1)));

  // Bearer key minted through Settings > API keys.
  const mint = await browserRequest(app, { method: 'POST', url: '/settings/api-keys', headers: { cookie }, payload: { name: 'agent' } });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'no key in the page');
  const pb = await app.inject({ method: 'GET', url: '/api/playbook', headers: { authorization: `Bearer ${key}` } });
  assert.equal(pb.statusCode, 200);
  assert.equal(pb.json().loop.length, 7);
  assert.ok(Object.keys(pb.json().tools).length >= 95);
});

test('/apps/playbook renders the loop with tool links for the owner; tabs and JSON work', async () => {
  const { cookie } = await signup();
  const res = await app.inject({ method: 'GET', url: '/apps/playbook', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Phase 0: Setup and connect/);
  assert.match(res.body, /Phase 6: Measure and repeat/);
  assert.match(res.body, /href="\/local\/map-rank"/);
  assert.match(res.body, /href="\/seo\/keyword-gap"/);

  const json = (await app.inject({ method: 'GET', url: '/apps/playbook?format=json', headers: { cookie } })).json();
  assert.equal(json.state, 'ok');
  assert.equal(json.tables.length, 7);
  assert.equal(json.tables.reduce((n, t) => n + t.rows.length, 0), playbook.step_count);

  const tools = (await app.inject({ method: 'GET', url: '/apps/playbook?format=json&tab=tools', headers: { cookie } })).json();
  assert.ok(tools.tables[0].rows.length >= 95);
  assert.ok(tools.tables[0].rows.some((r) => r.blocker && /PENDING-MARCOS/.test(r.blocker)));
  for (const tab of ['recon', 'swot', 'cadence', 'rules']) {
    const r = await app.inject({ method: 'GET', url: `/apps/playbook?tab=${tab}`, headers: { cookie } });
    assert.equal(r.statusCode, 200, tab);
  }
  const anon = await app.inject({ method: 'GET', url: '/apps/playbook' });
  assert.equal(anon.statusCode, 302);
});
