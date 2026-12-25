// test/r18-checklists-community.test.js — CompanyCam completion (2026-11-29): community checklist
// templates (migration 522). Publishing is a per-template opt-in; another workspace can browse the
// public list and copy a template into its own project (source 'community'); unpublishing removes
// it from the list and from copying. Nothing is public by default.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const extras = await import('../src/field/checklists-extra.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, scope: { workspaceId, projectId: p.insertId, userId } };
}

test('publish -> another workspace sees it and copies it; unpublish -> gone', async () => {
  const a = await tenant('pub@example.com');
  const b = await tenant('sub@example.com');
  const tpl = await field.createTemplate(a.scope, { name: 'Roof tear-off standard', items: ['Stage the dump trailer', 'Photograph every slope'] });
  // Not public by default: B sees nothing.
  assert.equal((await extras.listPublicTemplates(b.scope)).length, 0);
  await extras.setTemplatePublic(a.scope, { template_id: tpl.id, is_public: '1' });
  const list = await extras.listPublicTemplates(b.scope);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Roof tear-off standard');
  assert.equal(list[0].items, 2);
  // The publisher does not see their own template in the community list.
  assert.equal((await extras.listPublicTemplates(a.scope)).length, 0);
  const copy = await extras.copyPublicTemplate(b.scope, { template_id: tpl.id });
  const mine = await field.readTemplate(b.scope, copy.id);
  assert.equal(mine.source, 'community');
  assert.deepEqual(mine.items.map(i => i.text), ['Stage the dump trailer', 'Photograph every slope']);
  // Unpublish: the list empties and copying now 404s; B's copy is untouched.
  await extras.setTemplatePublic(a.scope, { template_id: tpl.id, is_public: '0' });
  assert.equal((await extras.listPublicTemplates(b.scope)).length, 0);
  await assert.rejects(() => extras.copyPublicTemplate(b.scope, { template_id: tpl.id }), /not in the community library/);
  assert.equal((await field.readTemplate(b.scope, copy.id)).name, 'Roof tear-off standard');
});

test('a workspace cannot publish a template it does not own', async () => {
  const a = await tenant('owner@example.com');
  const b = await tenant('other@example.com');
  const tpl = await field.createTemplate(a.scope, { name: 'Mine only', items: ['One step'] });
  await assert.rejects(() => extras.setTemplatePublic(b.scope, { template_id: tpl.id, is_public: '1' }));
  assert.equal((await extras.listPublicTemplates(b.scope)).length, 0);
});
