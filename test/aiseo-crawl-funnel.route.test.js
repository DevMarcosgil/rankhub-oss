import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const { buildApp } = await import('../src/app.js');
const { closePool, q } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { saveImport } = await import('../src/engines/log-store.js');

let app;
before(async () => {
  assert.ok(await dbAvailable(), 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

test('log analysis compares scoped stored crawl hits with submitted positive index and citation observations', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'funnel@example.com', password: 'fixture-password', workspaceName: 'Crawl funnel fixture' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'funnel.example'])).insertId;
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const browser = createBrowser(app, { cookie });
  const path = `/seo/log-file-analysis?project=${projectId}&tab=funnel`;
  const day = '2026-11-20';
  const record = (path, status, bot = 'OAI-SearchBot') => ({ day, bot, kind: 'ai', path, status, hits: 1 });
  const importRows = (projectId, rows) => saveImport({ workspaceId, projectId }, { userId, analysis: { lines: rows.length,
    parsed: rows.length, bot: rows.length, unparsed: 0, firstDay: day, lastDay: day, rows } });
  await importRows(projectId, [record('/', 200), record('/faq', 502), record('/faq', 200, 'GPTBot')]);
  const otherProject = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other Brand', 'other-funnel.example'])).insertId;
  await importRows(otherProject, [record('/faq', 200)]);

  const page = await browser.get(path);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Crawl to citation/);
  assert.match(page.body, /name="funnel_pages"/);
  const payload = { funnel_action: 'compare', funnel_engine: 'chatgpt', funnel_pages: '/\nhttps://funnel.example/faq',
    funnel_index_urls: '/faq', funnel_index_source: 'Indexed reference', funnel_index_date: day,
    funnel_citation_urls: '/', funnel_citation_source: 'Citation reference', funnel_citation_date: day, funnel_citation_complete: '1' };
  const given = await browser.post(`${path}&format=json`, payload);
  assert.equal(given.statusCode, 200, given.body);
  const info = given.json();
  assert.deepEqual(info.extra.funnel.report.counts, { cohort: 2, crawled: 1, indexed: 1, cited: 1 });
  assert.deepEqual(info.tables[0].rows, [
    { path: '/', crawl: 'Observed', index: 'Unknown', citation: 'Observed' },
    { path: '/faq', crawl: 'Not observed', index: 'Observed', citation: 'Not observed' },
  ]);
  const render = await browser.post(path, payload);
  assert.equal(render.statusCode, 200);
  assert.match(render.body, /Observed indexed/);
  assert.match(render.body, /Indexed reference/);
  assert.doesNotMatch(render.body, /href="[^"\n]*[?&](?:amp;)?funnel_/);
  const ignored = await browser.get(`${path}&format=json&funnel_action=compare&funnel_pages=%2F&funnel_engine=chatgpt`);
  assert.equal(ignored.json().extra.funnel.report, undefined);
});
