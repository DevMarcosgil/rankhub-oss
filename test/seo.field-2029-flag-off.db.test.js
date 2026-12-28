// Failing-first flag-off contract test for SEO_FIELD_2029 (default off).
// When SEO_FIELD_2029 is unset, no IA entry, MCP tool, public discovery file,
// or ROS page exists.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

delete process.env.SEO_FIELD_2029;
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { allTools } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { visibleTools } = await import('../src/api/mcp-tools.js');

let app;
before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: config.seo.field2029 is false, IA/tool/MCP surfaces are absent', () => {
  assert.equal(config.seo.field2029, false);
  assert.equal(allTools().some((t) => t.path === '/seo/field-2029'), false);
  assert.equal(getTool('seo/field-2029'), null);
  const mcpNames = visibleTools(() => false).map((t) => t.name);
  assert.equal(mcpNames.some((n) => n.startsWith('seo_field_2029_')), false);
});

test('flag off: /pros/:domain/llms.txt, /pros/:domain/agent.json, and /ros/grow/field-2029 are closed', async () => {
  const { workspaceId } = await createWorkspaceWithOwner({
    workspaceName: 'Dark Field Co',
    email: 'darkfield@example.com',
    password: 'localtestonly',
    name: 'Dan Dark',
    plan: 'internal',
  });
  const proj = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspaceId, 'Acme Dark', 'acmedark.example']);
  await q(
    'INSERT INTO project_profiles (workspace_id, project_id, tagline, service_area, public_enabled) VALUES (?, ?, ?, ?, 1)',
    [workspaceId, proj.insertId, 'Roofing services', 'Lexington, KY'],
  );

  const b = createBrowser(app);
  const llms = await b.get('/pros/acmedark.example/llms.txt');
  assert.ok([302, 404].includes(llms.statusCode), 'llms.txt closed while flag off: ' + llms.statusCode);
  const agent = await b.get('/pros/acmedark.example/agent.json');
  assert.ok([302, 404].includes(agent.statusCode), 'agent.json closed while flag off: ' + agent.statusCode);

  const login = await b.post('/login', { email: 'darkfield@example.com', password: 'localtestonly' });
  assert.ok([200, 302, 303].includes(login.statusCode));
  const ros = await b.get('/ros/grow/field-2029?project=' + proj.insertId);
  assert.equal(ros.statusCode, 404);
});
