// SEO indexing with the flags off (the default): the tool routes answer exactly as an unknown tool does, and neither
// tool is in the tool list the API and MCP read. This file runs in its own process and never sets the flags.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { allTools } = await import('../src/ia.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('flags are off in this process', () => {
  assert.equal(config.seo.indexnow, false);
  assert.equal(config.seo.urlInspection, false);
});

test('with the flags off, neither tool is in the tool list the API and MCP read', () => {
  const slugs = allTools().filter((t) => t.toolkit === 'seo').map((t) => t.slug);
  assert.equal(slugs.includes('indexnow'), false);
  assert.equal(slugs.includes('url-inspection'), false);
});

test('with the flags off, the tool routes answer exactly as an unknown tool does', async () => {
  const signed = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'off-tools@example.com', password: 'longenough123', name: 'Off', workspace: 'Off Co' } });
  const cookie = cookieFrom(signed);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'off-tools-test.com', name: 'Off', location_code: '1017874' } });
  const p = await one('SELECT id FROM projects WHERE domain = ?', ['off-tools-test.com']);
  const b = createBrowser(app, { cookie });
  const unknown = await b.get(`/seo/no-such-tool-xyz?project=${p.id}`);
  for (const slug of ['indexnow', 'url-inspection']) {
    const r = await b.get(`/seo/${slug}?project=${p.id}`);
    assert.equal(r.statusCode, unknown.statusCode, `${slug} status`);
    assert.equal(
      String(r.body).split(slug).join('SLUG'),
      String(unknown.body).split('no-such-tool-xyz').join('SLUG'),
      `${slug} body matches an unknown tool`,
    );
  }
});
