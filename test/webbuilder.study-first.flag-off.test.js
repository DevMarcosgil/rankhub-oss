// Website Builder — Study-First (STUDY_FIRST) flag-off contract:
// WEBSITE_BUILDER on, STUDY_FIRST unset. The builder must behave EXACTLY as
// WB-2 does today: no study tools in the catalog or registry, no study
// routes, and createSite ignores a study_category as if it never existed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WEBSITE_BUILDER = '1';
delete process.env.STUDY_FIRST;
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { TOOLKITS, allTools } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const S = await import('../src/webbuilder/store.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag off: no study-first config, toolkit entries or handlers', () => {
  assert.equal(!!config.websites?.studyFirst, false);
  const sitesTk = TOOLKITS.find((t) => t.key === 'sites');
  assert.ok(sitesTk, 'sites toolkit exists (WEBSITE_BUILDER is on)');
  assert.ok(!allTools().some((t) => String(t.key || '').includes('study')), 'no study tools in the catalog');
  for (const slug of ['study_categories', 'study_brief', 'study_update_brief', 'study_restudy']) {
    assert.equal(getTool(`sites/${slug}`), null, `sites/${slug} must not be registered while STUDY_FIRST is off`);
  }
  assert.ok(getTool('sites/create_from_template'), 'the existing builder tools are untouched');
});

test('flag off: createSite with a study_category produces the plain template draft', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'sf-off@example.com', password: 'longenough123', workspaceName: 'SF Off Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', 'sf-off.example']);
  const projectId = Number(p.insertId);
  const { site, snapshot } = await S.createSite(workspaceId, projectId, { template_slug: 'trade-pro', name: 'Acme Site', business_name: 'Acme Roofing', study_category: 'roofing' }, 'user', userId);
  assert.equal(snapshot.studyFirst, undefined, 'no study-first stamp while the flag is off');
  assert.equal(site.status, 'draft');
  const types = snapshot.pages[0].sections.map((s) => s.type);
  assert.deepEqual(types, ['hero', 'services', 'gallery', 'stats', 'testimonials', 'cta', 'contact'], 'template order untouched');
  const rows = await q('SELECT COUNT(*) AS n FROM wb_study_corpora');
  assert.equal(Number(rows[0].n), 0, 'no corpus rows are planted while the flag is off');
  assert.ok(one);
});
