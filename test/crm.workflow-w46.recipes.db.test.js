// test/crm.workflow-w46.recipes.db.test.js - GHL parity W4.6, row D-A3-048 (comment recipes) against the test database (CI).
// Flag off: the recipe list is the same as before and the two comment recipes cannot be created. Flag on: each creates a DRAFT
// (never published, nothing sent) in the Recipes folder with its comment trigger. Invented data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowCommentRecipes = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowCommentRecipes = false; });

test('D-A3-048 flag off: the recipe list is unchanged and a comment recipe cannot be created', async () => {
  assert.equal(wf.recipesFor(), wf.RECIPES);
  assert.equal(wf.RECIPES.some((r) => r.key === 'fb_comment_keyword_tag'), false);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w46-recipe-off@example.com', password: 'longenough123', workspaceName: 'WS recipe off' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'recipe-off.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner', customUrl: true };
  await assert.rejects(() => wf.createFromRecipe(scope, { recipe: 'fb_comment_keyword_tag' }), (e) => e.statusCode === 404);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const r = await b.get(`/crm/workflows?project=${p.insertId}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Facebook comment with a keyword|Instagram comment with a keyword/);
});

test('D-A3-048 flag on: each comment recipe creates a draft with its comment trigger, nothing published, nothing sent', async () => {
  config.crm.workflowCommentRecipes = true;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w46-recipe-on@example.com', password: 'longenough123', workspaceName: 'WS recipe on' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'recipe-on.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner', customUrl: true };
  assert.equal(wf.recipesFor().length, wf.RECIPES.length + 2);
  for (const [key, trig] of [['fb_comment_keyword_tag', 'facebook_comment_s_on_a_post'], ['ig_comment_keyword_tag', 'instagram_comment_s_on_a_post']]) {
    const out = await wf.createFromRecipe(scope, { recipe: key });
    const w = await one('SELECT * FROM crm_workflows WHERE id=?', [out.id]);
    assert.equal(w.status, 'draft', key);
    assert.equal(w.published_version_id, null, key);
    assert.equal(w.folder, 'Recipes');
    assert.equal(JSON.parse(w.draft_definition).trigger.type, trig);
  }
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflows WHERE status='published'")).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [workspaceId])).n), 0);
});
