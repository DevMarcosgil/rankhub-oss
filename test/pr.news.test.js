import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.SMTP_HOST;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const news = await import('../src/jobs/news_watch.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/pr.js');
const { PLANS } = await import('../src/plans.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond, Kentucky")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: { id: pr.insertId, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874, location_name: 'Richmond, Kentucky' } };
}

// Shape from the serp/google/news/live/advanced doc: news_search items + top_stories groups.
const newsResponse = { status_code: 20000, cost: 0.003, tasks: [{ status_code: 20000, cost: 0.003, result: [{ items: [
  { type: 'news_search', rank_group: 1, rank_absolute: 1, domain: 'www.richmondregister.com', title: 'Local roofer wins award', url: 'https://www.richmondregister.com/a1', snippet: 'Acme Roofing...', timestamp: '2026-09-20 10:00:00 +00:00' },
  { type: 'top_stories', rank_group: 1, rank_absolute: 2, title: 'Storms', items: [{ type: 'top_stories_element', source: 'WKYT', domain: 'www.wkyt.com', title: 'Storm damage', url: 'https://www.wkyt.com/s1', timestamp: '2026-09-21 10:00:00 +00:00' }] },
] }] }] };

test('news_watch job stores mentions once, re-schedules daily, sends a digest when alerts + mail exist', async () => {
  const { workspace, project } = await seed();
  await q('INSERT INTO alert_settings (project_id, email, frequency, include_mentions) VALUES (?, "m@example.com", "daily", 1)', [project.id]);
  let calls = 0;
  news.deps.http = async (endpoint, tasks) => { calls++; assert.equal(endpoint, 'serp/google/news/live/advanced'); assert.ok(tasks[0].keyword && tasks[0].location_code === 1017874); return newsResponse; };
  const sent = [];
  news.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  await news.scheduleFor(project.id, workspace.id);
  await news.scheduleFor(project.id, workspace.id); // dedupe
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 1);
  const s = await tick();
  assert.equal(s.requeued, 1);
  assert.equal(calls, 2, 'one call per brand term (name + domain)');
  const rows = await q('SELECT domain, term FROM mentions ORDER BY id');
  assert.equal(rows.length, 2, 'same URLs from the second term are deduped');
  assert.deepEqual(rows.map((r) => r.domain).sort(), ['richmondregister.com', 'wkyt.com']);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /2 new mentions/);
  const job = await one('SELECT state, run_after, payload FROM jobs');
  assert.equal(job.state, 'queued');
  assert.ok(new Date(job.run_after).getTime() > Date.now() + 20 * 3600 * 1000, 'next run ~24h out');
  // second run finds nothing new -> no digest
  await q('UPDATE jobs SET run_after = NOW()');
  await tick();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM mentions')).n), 2);
  assert.equal(sent.length, 1);
  const alert = await one('SELECT last_sent_at FROM alert_settings');
  assert.ok(alert.last_sent_at);
  news.deps.http = undefined; news.deps.mail = undefined;

  const ctx = { workspace, project, plan: PLANS.internal, dfs: { isConfigured: () => true }, input: {}, req: { query: {} } };
  const mm = await getTool('pr/media-monitoring').handler(ctx);
  assert.equal(mm.state, 'ok');
  assert.equal(mm.tables[0].rows.length, 2);
  const dash = await getTool('pr/dashboard').handler(ctx);
  assert.equal(dash.kpis[0].value, 2);
});

test('media list edits feed saved contact search and outreach stays separate', async () => {
  const { workspace, project } = await seed();
  const h = getTool('pr/media-lists').handler;
  const ctx = (query) => ({ workspace, project, plan: PLANS.internal, req: { query, method: query.action ? 'POST' : 'GET', auth: { workspace, user: { role: 'owner' } } }, input: {} });
  let vm = await h(ctx({}));
  assert.equal(vm.state, 'empty');
  vm = await h(ctx({ action: 'add', outlet: 'Richmond Register', domain: 'richmondregister.com', email: 'news@rr.com' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows.length, 1);
  assert.equal(vm.tables[0].rows[0].list, 'Default');
  vm = await h(ctx({ action: 'newlist', listName: 'TV' }));
  assert.equal(vm.extra.lists.length, 2);
  const item = await one('SELECT id FROM media_list_items');
  vm = await h(ctx({ action: 'remove', item: String(item.id) }));
  assert.equal(vm.tables[0].rows.length, 0);
  // tenant isolation: another workspace cannot remove our item
  const other = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("O", "o-1", "free")');
  await h(ctx({ action: 'add', outlet: 'X' }));
  const mine = await one('SELECT id FROM media_list_items');
  await h({ workspace: { id: other.insertId }, project: null, plan: PLANS.free, req: { query: { action: 'remove', item: String(mine.id) } }, input: {} });
  assert.ok(await one('SELECT id FROM media_list_items WHERE id = ?', [mine.id]));

  const cs = await getTool('pr/contact-search').handler({ ...ctx({}), req: { auth: { workspace, user: { role: 'owner' } }, query: {} } });
  assert.equal(cs.state, 'ok');
  assert.equal(cs.tables[0].rows[0].outlet, 'X');
  assert.match(cs.computed, /no third-party directory/i);
  const em = await getTool('pr/emails').handler(ctx({}));
  assert.equal(em.state, 'needs');
  assert.match(em.needs.envVar, /GHL_PIT/);
  const al = await getTool('pr/alerts').handler(ctx({}));
  assert.equal(al.state, 'needs');
  assert.match(al.needs.envVar, /SMTP_HOST/);
  const cited = await getTool('pr/ai-cited-media').handler(ctx({}));
  assert.equal(cited.state, 'empty');
});

test('contact search scopes every row and filter to one project, omitting private notes and addresses', async () => {
  const { workspace, project } = await seed();
  const auth = { kind: 'session', workspace, user: { role: 'viewer' } };
  const search = (query = {}, who = auth, selected = project) =>
    getTool('pr/contact-search').handler({ workspace, project: selected, req: { auth: who, query }, input: {} });
  assert.equal((await search()).state, 'empty');
  const other = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("Other", "other-pr", "internal")');
  const second = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Second", "second.example", 1017874, "Richmond")', [workspace.id]);
  async function addList(ws, pid, name) {
    const list = await q('INSERT INTO media_lists (workspace_id, project_id, name) VALUES (?, ?, ?)', [ws, pid, name]);
    await q('INSERT INTO media_list_items (list_id, outlet, domain, contact_name, email, notes, topic) VALUES (?,?,?,?,?,?,?)',
      [list.insertId, name+' Register', 'local.example', 'Alex Smith', 'private@local.example', 'Hidden comment', name+' roofing']);
    return list.insertId;
  }
  const list = await addList(workspace.id, project.id, 'Valley');
  await q('INSERT INTO media_list_items (list_id, outlet, topic) VALUES (?, ?, ?)', [list, 'Radio_100%', 'Home']);
  const wrongList = await addList(workspace.id, second.insertId, 'Secret project');
  await addList(workspace.id, null, 'Secret unassigned');
  await addList(other.insertId, project.id, 'Secret workspace');
  const page = await search();
  assert.equal(page.headMethod, 'get');
  assert.equal(page.tables[0].rows.length, 2);
  assert.doesNotMatch(JSON.stringify(page), /Secret|private@|Hidden comment/);
  const named = await search({ keyword: 'smith roofing', list: String(list), email: 'saved' });
  assert.equal(named.tables[0].rows.length, 1);
  assert.equal(named.tables[0].rows[0].contact, 'Alex Smith');
  assert.equal(named.tables[0].rows[0].emailStatus, 'On file');
  assert.equal((await search({ keyword: 'local.example' })).tables[0].rows.length, 1);
  assert.equal((await search({ keyword: '_100%', topic: 'Home', email: 'missing' })).tables[0].rows.length, 1);
  assert.equal((await search({ list: String(wrongList) })).state, 'empty');
  for (const keyword of ['Hidden comment', 'private@', 'Secret', 'no match']) {
    const none = await search({ keyword });
    assert.equal(none.state, 'empty');
    assert.ok(none.actions.some(a => a.label === 'Clear filters'));
  }
  for (const query of [{ page: '-1' }, { list: '1 OR 1' }, { keyword: ['a','b'] }, { email: 'anything' }])
    assert.equal((await search(query)).statusCode, 400);
  assert.equal((await search({ share_view: '1' })).statusCode, 403);
  assert.equal((await search({}, { ...auth, kind:'api-key', scopes:[] })).statusCode, 403);
  assert.equal((await search({}, { ...auth, workspace: {id: other.insertId} })).statusCode, 403);
  assert.equal((await search({}, auth, null)).state, 'empty');
});

test('the same media list name stays separate across projects and edits cannot cross that boundary', async () => {
  const { workspace, project } = await seed();
  const id = (await q('INSERT INTO projects (workspace_id,name,domain,location_code,location_name) VALUES (?, "Second", "second.example", 1017874, "Example")', [workspace.id])).insertId;
  const media = (pid,query={},role='owner',method='POST') => getTool('pr/media-lists').handler({
    workspace, project:{id:pid}, req:{query,method,auth:{workspace,user:{role}}}
  });
  await media(project.id,{action:'add',outlet:'First'});
  const saved=await media(id,{action:'add',outlet:'Other'});
  assert.equal(saved.extra.lists.length,1);
  assert.deepEqual(saved.tables[0].rows.map(r=>r.outlet),['Other']);
  const list=saved.extra.lists[0].id;
  const item=(await one('SELECT id FROM media_list_items WHERE list_id=?',[list])).id;
  await media(project.id,{action:'remove',item});
  await media(project.id,{action:'add',list,outlet:'Forbidden'});
  await media(project.id,{action:'removelist',list});
  assert.equal((await media(id,{action:'remove',item},'viewer')).statusCode,403);
  await media(id,{action:'remove',item},'owner','GET');
  assert.deepEqual((await media(id)).tables[0].rows.map(r=>r.outlet),['Other']);
  assert.deepEqual((await media(project.id)).tables[0].rows.map(r=>r.outlet),['First']);
  await media(id,{action:'removelist',list});
  assert.equal((await media(id)).state,'empty');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM media_list_items WHERE list_id=?',[list])).n),0);
});

test('flattenNews and brandTerms', () => {
  const flat = news.flattenNews(newsResponse.tasks[0].result[0].items);
  assert.equal(flat.length, 2);
  assert.deepEqual(news.brandTerms({ name: 'RankHub Workspace', domain: 'acmeproperty.example' }), ['"Workspace Owner"', 'acmeproperty.example']);
});
