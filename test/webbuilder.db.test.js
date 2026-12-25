// Website Builder WB-2 — DB tests: create-from-template, the Agentic chat
// edit round-trip, Undo/Redo, History/Restore, checkpoints, draft-vs-live
// separation, cross-project absence, harness tools, and the public lead
// path. Run with its own database (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WEBSITE_BUILDER = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const S = await import('../src/webbuilder/store.js');
const K = await import('../src/api/keys.js');
const { parseScopes } = await import('../src/security.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `wb-${seq}@example.com`, password: 'longenough123', workspaceName: `WB Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `wb-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function keyAuth(t) {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'wb test', scopes: ['read', 'run', 'toolkit:sites'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
}
const tool = async (t, slug, params = {}) => {
  const auth = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'sites', slug, args: { project: t.projectId, ...params }, method: 'POST' });
  return { status: res.status, ...(res.body || {}) };
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('create from template: site + version 1 + page mirror, scoped to the project', async () => {
  const t = await tenant();
  const { site, snapshot } = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'trade-pro', name: 'Acme Site', business_name: 'Acme Roofing' }, 'user', t.userId);
  assert.equal(site.status, 'draft');
  assert.equal(site.head_seq, 1);
  assert.equal(site.live_seq, null);
  assert.equal(snapshot.businessName, 'Acme Roofing');
  const pages = await q('SELECT * FROM wb_site_pages WHERE site_id=? ORDER BY sort', [site.id]);
  assert.equal(pages.length, snapshot.pages.length);
  const other = await tenant();
  assert.equal(await S.getSite(other.workspaceId, other.projectId, site.id), null, 'foreign project sees absence, not the site');
  await assert.rejects(() => S.createSite(t.workspaceId, t.projectId, { template_slug: 'nope' }), /Unknown template/);
});

test('chat edit round-trip + undo/redo + history + restore + checkpoint', async () => {
  const t = await tenant();
  const { site, snapshot } = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'summit-lead', name: 'Summit' }, 'user', t.userId);
  const basePrimary = snapshot.tokens.primary;

  const edited = await S.chat(t.workspaceId, t.projectId, site.id, 'make the hero darker');
  assert.equal(edited.changed, true);
  assert.equal(edited.seq, 2);
  const draft2 = await S.getDraft(await S.getSite(t.workspaceId, t.projectId, site.id));
  assert.notEqual(draft2.snapshot.tokens.primary, basePrimary);

  const undone = await S.chat(t.workspaceId, t.projectId, site.id, 'undo that');
  assert.equal(undone.changed, true);
  const draftBack = await S.getDraft(await S.getSite(t.workspaceId, t.projectId, site.id));
  assert.equal(draftBack.snapshot.tokens.primary, basePrimary, 'undo restored the original token');

  const redone = await S.redo(t.workspaceId, t.projectId, site.id);
  assert.equal(redone.seq, 2);

  const hist = await S.history(t.workspaceId, t.projectId, site.id);
  assert.equal(hist.length, 2);
  assert.equal(hist[0].is_head, true);

  const cp = await S.checkpoint(t.workspaceId, t.projectId, site.id, 'Before rebrand');
  assert.equal(cp.seq, 3);
  const hist2 = await S.history(t.workspaceId, t.projectId, site.id);
  assert.equal(hist2.find((h) => h.seq === 3).checkpoint_name, 'Before rebrand');

  const restored = await S.restoreVersion(t.workspaceId, t.projectId, site.id, 1);
  assert.equal(restored.seq, 4);
  assert.equal(restored.snapshot.tokens.primary, basePrimary, 'restore copied v1 as a new head snapshot');
});

test('draft vs live: edits after publish never touch the live snapshot until re-publish', async () => {
  const t = await tenant();
  const { site } = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'clean-local', name: 'Clean' }, 'user', t.userId);
  await S.publish(t.workspaceId, t.projectId, site.id);
  const live1 = await S.getLive(await S.getSite(t.workspaceId, t.projectId, site.id));
  assert.equal(live1.seq, 1);

  await S.chat(t.workspaceId, t.projectId, site.id, 'make it navy');
  const siteNow = await S.getSite(t.workspaceId, t.projectId, site.id);
  const live2 = await S.getLive(siteNow);
  assert.equal(live2.seq, 1, 'live still v1 after a draft edit');
  assert.equal(JSON.stringify(live2.snapshot), JSON.stringify(live1.snapshot), 'live snapshot byte-identical');

  const pub = await S.getPublishedBySlug(site.slug);
  assert.ok(pub, 'published site resolves publicly by slug');
  assert.equal(pub.snapshot.tokens.primary, live1.snapshot.tokens.primary);

  await S.publish(t.workspaceId, t.projectId, site.id);
  const pub2 = await S.getPublishedBySlug(site.slug);
  assert.equal(pub2.snapshot.tokens.primary, '#0b1f3a', 're-publish promoted the navy draft');
});

test('harness tools: create → apply_edit → history → undo → publish, all scoped', async () => {
  const t = await tenant();
  const made = await tool(t, 'create_from_template', { template_slug: 'one-page-link', name: 'Link Page', business_name: 'Acme' });
  const siteId = made.extra.site.id;
  const edited = await tool(t, 'apply_edit', { site_id: siteId, ops: [{ op: 'set_token', key: 'accent', value: '#ff0000' }] });
  assert.equal(edited.state, 'ok');
  assert.equal(edited.extra.seq, 2);
  const hist = await tool(t, 'history', { site_id: siteId });
  assert.equal(hist.extra.history.length, 2);
  const undone = await tool(t, 'undo', { site_id: siteId });
  assert.equal(undone.state, 'ok');
  const pub = await tool(t, 'publish', { site_id: siteId });
  assert.equal(pub.state, 'ok');
  const listed = await tool(t, 'list', {});
  assert.equal(listed.extra.sites.length, 1);
  assert.equal(listed.extra.templates.length, 4);
  const other = await tenant();
  const foreign = await tool(other, 'get', { site_id: siteId });
  assert.notEqual(foreign.state, 'ok', 'another workspace/project cannot read the site');
});

test('public lead: captured on site_leads, honeypot stores nothing', async () => {
  const t = await tenant();
  const { site } = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'summit-lead', name: 'Lead Site' }, 'user', t.userId);
  await S.publish(t.workspaceId, t.projectId, site.id);
  const pub = await S.getPublishedBySlug(site.slug);
  const out = await S.submitLead(pub.site, { name: 'Dawn', phone: '859-555-0100', email: 'dawn@example.com', message: 'Leak over the garage' });
  assert.ok(out.lead_id);
  const lead = await one('SELECT * FROM wb_site_leads WHERE id=?', [out.lead_id]);
  assert.equal(lead.name, 'Dawn');
  assert.equal(lead.site_id, Number(site.id));
  const spam = await S.submitLead(pub.site, { name: 'Bot', company_website: 'http://spam.example' });
  assert.equal(spam.spam, true);
  const count = await one('SELECT COUNT(*) AS c FROM wb_site_leads WHERE site_id=?', [site.id]);
  assert.equal(Number(count.c), 1, 'honeypot submission stored nothing');
});
