// test/social.w74-plus.test.js - GHL parity W7.4, second pass of the Social Planner library: saved post searches (D-A5-018),
// copy a failed post to a draft (D-A5-026), edit forms for hashtag groups (D-A5-009) and templates (D-A5-029), and the MCP tools
// for them. Real database; invented names and example.com text only. Nothing here reaches a network or schedules a post: a
// copied failed post is a draft, and every flag defaults off.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { toRestCall, visibleTools } = await import('../src/api/mcp-tools.js');
const { createKey } = await import('../src/api/keys.js');

const FLAGS = ['socialSavedViews', 'socialFailedCopy', 'socialHashtagEdit', 'socialTemplateEdit', 'socialLibraryApi'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); config.social.libraryEnabled = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.social.libraryEnabled = true; setFlags(true); });

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
const planner = (b, projectId, payload) => b.post(`/social/planner?format=json&project=${projectId}`, payload);
const page = (b, projectId, qs = '') => b.get(`/social/planner?project=${projectId}${qs ? `&${qs}` : ''}`);
const count = async (sql, args) => Number((await q(sql, args))[0].n);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}
async function addProject(t, name) {
  return (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `${name.toLowerCase()}.example`])).insertId;
}
async function failedPost(projectId, body = 'Gutter words that failed to publish.') {
  return (await q('INSERT INTO social_posts (project_id, channel, body, status, error, meta) VALUES (?, "facebook", ?, "failed", "Meta refused the post", ?)', [projectId, body, JSON.stringify({ title: 'Gutters', link: 'https://example.com/gutters' })])).insertId;
}

// ---------- flags off ----------

test('flags off: no saved searches, no copy button, no edit forms, no new MCP tools, and the new actions are refused', async () => {
  setFlags(false);
  const a = await tenant('plus-off@example.com');
  const failedId = await failedPost(a.projectId);
  const tplSave = await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Off tip', text: 'Off tip words here.', channels: ['facebook'] });
  assert.equal(tplSave.statusCode, 200);
  const [tpl] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  const grpSave = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Off group', tags: '#off' });
  assert.equal(grpSave.statusCode, 200);
  const [grp] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);

  const cal = await page(a.b, a.projectId, 'q=gutter');
  assert.equal(cal.statusCode, 200);
  assert.doesNotMatch(cal.body, /Saved searches/);
  assert.doesNotMatch(cal.body, /Save this search/);
  assert.doesNotMatch(cal.body, /Copy to draft/);
  const lib = await page(a.b, a.projectId, `tab=library&edit=template:${tpl.id}`);
  assert.doesNotMatch(lib.body, /Edit the template/);
  assert.doesNotMatch(lib.body, /tab=library&edit=/);
  const lib2 = await page(a.b, a.projectId, `tab=library&edit=hashtag:${grp.id}`);
  assert.doesNotMatch(lib2.body, /Edit the hashtag group/);

  const v = await planner(a.b, a.projectId, { action: 'view-save', view_name: 'Off', view_query: 'gutter' });
  const c = await planner(a.b, a.projectId, { action: 'failed-copy', post_id: failedId });
  assert.equal(v.statusCode, 404);
  assert.equal(c.statusCode, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_saved_views'), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND status="draft"', [a.projectId]), 0, 'the refused copy wrote no draft');

  const off = visibleTools(() => false).map((t) => t.name);
  for (const n of ['social_library', 'social_post_search', 'social_hashtag_save', 'social_hashtag_delete', 'social_template_save', 'social_template_delete', 'social_failed_copy']) assert.equal(off.includes(n), false, `${n} hidden while off`);
});

// ---------- saved searches (D-A5-018) ----------

test('saved searches: save the words typed in the search, open again, delete in two steps; another workspace and another project see nothing', async () => {
  const a = await tenant('plus-views@example.com');
  const shown = await page(a.b, a.projectId, 'q=gutter');
  assert.match(shown.body, /Save this search/);

  const saved = await planner(a.b, a.projectId, { action: 'view-save', view_name: 'Gutters', view_query: 'gutter' });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  const [row] = await q('SELECT id, query FROM social_saved_views WHERE project_id=? AND workspace_id=?', [a.projectId, a.workspaceId]);
  assert.equal(row.query, 'gutter');

  const list = await page(a.b, a.projectId);
  assert.match(list.body, /Gutters/);
  assert.match(list.body, /tab=calendar&amp;q=gutter|tab=calendar&q=gutter/);

  const dup = await planner(a.b, a.projectId, { action: 'view-save', view_name: 'Gutters', view_query: 'other' });
  assert.equal(dup.statusCode, 409);
  const blank = await planner(a.b, a.projectId, { action: 'view-save', view_name: 'Empty', view_query: '   ' });
  assert.equal(blank.statusCode, 400);

  const ask = await page(a.b, a.projectId, `tab=calendar&ask=view:${row.id}`);
  assert.match(ask.body, /Yes, delete/);
  const bare = await planner(a.b, a.projectId, { action: 'view-delete', view_id: row.id });
  assert.equal(bare.statusCode, 400);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_saved_views'), 1);

  // Another workspace cannot delete it, and another project of the same workspace cannot either.
  const other = await tenant('plus-views-other@example.com');
  const foreign = await planner(other.b, other.projectId, { action: 'view-delete', view_id: row.id, confirm: 'yes' });
  assert.equal(foreign.statusCode, 404);
  const sibling = await addProject(a, 'Sibling');
  const sib = await planner(a.b, sibling, { action: 'view-delete', view_id: row.id, confirm: 'yes' });
  assert.equal(sib.statusCode, 404);
  const siblingPage = await page(a.b, sibling);
  assert.doesNotMatch(siblingPage.body, /Gutters/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_saved_views'), 1);

  const gone = await planner(a.b, a.projectId, { action: 'view-delete', view_id: row.id, confirm: 'yes' });
  assert.equal(gone.statusCode, 200, gone.body.slice(0, 300));
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_saved_views'), 0);
});

// ---------- copy a failed post (D-A5-026) ----------

test('copy a failed post: a new draft on the same network with no time; the failed post is not changed and nothing is scheduled', async () => {
  const a = await tenant('plus-copy@example.com');
  const failedId = await failedPost(a.projectId);
  const shown = await page(a.b, a.projectId);
  assert.match(shown.body, /Copy to draft/);

  const copied = await planner(a.b, a.projectId, { action: 'failed-copy', post_id: failedId });
  assert.equal(copied.statusCode, 200, copied.body.slice(0, 300));

  const drafts = await q('SELECT id, channel, body, status, scheduled_at, error FROM social_posts WHERE project_id=? AND id<>?', [a.projectId, failedId]);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].channel, 'facebook');
  assert.equal(drafts[0].body, 'Gutter words that failed to publish.');
  assert.equal(drafts[0].scheduled_at, null);
  assert.ok(['draft'].includes(drafts[0].status), `status ${drafts[0].status}`);

  const original = (await q('SELECT status, error FROM social_posts WHERE id=?', [failedId]))[0];
  assert.equal(original.status, 'failed');
  assert.equal(original.error, 'Meta refused the post');
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND status IN ("scheduled","submitting","published")', [a.projectId]), 0);
});

test('copy a failed post: refused for another workspace, for another project of the same workspace, and for a post that did not fail', async () => {
  const a = await tenant('plus-copy-iso@example.com');
  const failedId = await failedPost(a.projectId);
  const sibling = await addProject(a, 'Sibling copy');
  const other = await tenant('plus-copy-other@example.com');

  const foreign = await planner(other.b, other.projectId, { action: 'failed-copy', post_id: failedId });
  assert.equal(foreign.statusCode, 404);
  const fromSibling = await planner(a.b, sibling, { action: 'failed-copy', post_id: failedId });
  assert.equal(fromSibling.statusCode, 404);
  const okId = (await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "facebook", "Still a draft words.", "draft")', [a.projectId])).insertId;
  const notFailed = await planner(a.b, a.projectId, { action: 'failed-copy', post_id: okId });
  assert.equal(notFailed.statusCode, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts'), 2, 'no copy was written');
});

// ---------- edit forms (D-A5-009, D-A5-029) ----------

test('edit a template and rename or retag a hashtag group from the Library tab, each behind its own flag', async () => {
  const a = await tenant('plus-edit@example.com');
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Tip', text: 'Old tip words here.', channels: ['facebook'] });
  await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Local', tags: '#old' });
  const [tpl] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  const [grp] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);

  const form = await page(a.b, a.projectId, `tab=library&edit=template:${tpl.id}`);
  assert.match(form.body, /Edit the template/);
  assert.match(form.body, /value="Tip"/);
  const gform = await page(a.b, a.projectId, `tab=library&edit=hashtag:${grp.id}`);
  assert.match(gform.body, /Edit the hashtag group/);

  const t2 = await planner(a.b, a.projectId, { action: 'template-save', template_id: tpl.id, template_name: 'Tip', text: 'New tip words here.', title: 'Tip', channels: ['facebook'] });
  assert.equal(t2.statusCode, 200, t2.body.slice(0, 300));
  const g2 = await planner(a.b, a.projectId, { action: 'hashtag-save', group_id: grp.id, name: 'Lexington', tags: '#lexington #realestate' });
  assert.equal(g2.statusCode, 200, g2.body.slice(0, 300));
  const [t] = await q('SELECT body, title FROM social_post_templates WHERE id=?', [tpl.id]);
  assert.equal(t.body, 'New tip words here.');
  assert.equal(t.title, 'Tip');
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_post_templates WHERE project_id=?', [a.projectId]), 1, 'an edit does not add a template');
  const [g] = await q('SELECT name, tags FROM social_hashtag_groups WHERE id=?', [grp.id]);
  assert.equal(g.name, 'Lexington');
  assert.equal(g.tags, '#lexington #realestate');
});

test('the edit forms are separate: the template form stays hidden while only the hashtag flag is on', async () => {
  setFlags(false);
  config.crm.socialHashtagEdit = true;
  const a = await tenant('plus-edit-split@example.com');
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Split', text: 'Split tip words here.', channels: ['facebook'] });
  const [tpl] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  const hidden = await page(a.b, a.projectId, `tab=library&edit=template:${tpl.id}`);
  assert.doesNotMatch(hidden.body, /Edit the template/);
});

// ---------- MCP tools ----------

test('MCP: the library tools press the planner buttons, refuse a write without confirm, and are listed only while their flag is on', () => {
  const refused = toRestCall('social_failed_copy', { project: 3, post_id: 9 });
  assert.equal(refused.local?.isError, true, 'no confirm, no call');
  const w = toRestCall('social_failed_copy', { project: 3, post_id: 9, confirm: true });
  assert.equal(w.method, 'POST');
  assert.equal(w.path, '/api/v1/tools/social/planner');
  assert.deepEqual(w.body, { project: 3, run: true, confirm: true, action: 'failed-copy', params: { post_id: 9 } });

  const del = toRestCall('social_hashtag_delete', { project: 3, group_id: 4, confirm: true });
  assert.deepEqual(del.body.params, { group_id: 4, confirm: 'yes' });
  assert.equal(del.body.action, 'hashtag-delete');
  const tdel = toRestCall('social_template_delete', { project: 3, template_id: 5, confirm: true });
  assert.deepEqual(tdel.body.params, { template_id: 5, confirm: 'yes' });

  const read = toRestCall('social_library', { project: 3 });
  assert.equal(read.body.params.tab, 'library');
  assert.equal(read.body.run, undefined);
  assert.equal(read.body.action, undefined);
  const search = toRestCall('social_post_search', { project: 3, q: 'gutter' });
  assert.deepEqual(search.body.params, { tab: 'calendar', q: 'gutter' });

  const names = (flag) => visibleTools(flag).map((t) => t.name);
  assert.equal(names(() => false).includes('social_library'), false);
  assert.equal(names((k) => k === 'socialLibraryApi').includes('social_library'), true);
  assert.equal(names((k) => k === 'socialLibraryApi').includes('social_failed_copy'), false);
  assert.equal(names((k) => k === 'socialFailedCopy').includes('social_failed_copy'), true);
});

// ---------- review: nothing here reaches the publisher, and the API key rules hold ----------

async function keyFor(t, scopes) {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: `k-${scopes.join('')}`, scopes, expiresDays: 30 });
  return (payload) => app.inject({ method: 'POST', url: '/api/v1/tools/social/planner', headers: { authorization: `Bearer ${k.raw}` }, payload });
}

test('copy a failed post: no time, no approval, no queue, no schedule link is carried over, even when the failed row had them', async () => {
  const a = await tenant('plus-copy-carry@example.com');
  const qid = (await q('INSERT INTO social_queues (workspace_id, project_id, name, slots, channels, active) VALUES (?,?,?,?,?,1)', [a.workspaceId, a.projectId, 'Q', '[]', 'facebook'])).insertId;
  const hourAgo = new Date(Date.now() - 3600000);
  const failedId = (await q('INSERT INTO social_posts (project_id, channel, body, status, error, scheduled_at, planned_at, approval_status, queue_id, story) VALUES (?, "facebook", "Carry words that failed.", "failed", "boom", ?, ?, "approved", ?, 1)', [a.projectId, hourAgo, hourAgo, qid])).insertId;
  const r = await planner(a.b, a.projectId, { action: 'failed-copy', post_id: failedId });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const [d] = await q('SELECT status, scheduled_at, planned_at, approval_status, queue_id, recurrence_id, rss_feed_id, external_id FROM social_posts WHERE project_id=? AND id<>?', [a.projectId, failedId]);
  assert.equal(d.status, 'draft');
  assert.equal(d.scheduled_at, null);
  assert.equal(d.planned_at, null);
  assert.ok(!d.approval_status || d.approval_status === 'none', `approval ${d.approval_status}`);
  assert.equal(d.queue_id, null);
  assert.equal(d.recurrence_id, null);
  assert.equal(d.rss_feed_id, null);
  assert.equal(d.external_id, null);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND id<>? AND (status<>"draft" OR scheduled_at IS NOT NULL OR queue_id IS NOT NULL OR approval_status IN ("pending","approved"))', [a.projectId, failedId]), 0);
});

test('hashtag retag and template edit never change a post that is scheduled or waiting for approval', async () => {
  const a = await tenant('plus-no-touch@example.com');
  await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Local', tags: '#old' });
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Tip', text: 'Old tip words here.', channels: ['facebook'] });
  const [g] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  const [t] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  const when = new Date(Date.now() + 86400000);
  await q('INSERT INTO social_posts (project_id, channel, body, status, scheduled_at) VALUES (?, "facebook", "Old tip words here. #old", "scheduled", ?)', [a.projectId, when]);
  await q('INSERT INTO social_posts (project_id, channel, body, status, planned_at, approval_status) VALUES (?, "facebook", "Old tip words here. #old", "draft", ?, "pending")', [a.projectId, when]);
  const snap = () => q('SELECT id, body, status, scheduled_at, planned_at, approval_status FROM social_posts WHERE project_id=? ORDER BY id', [a.projectId]);
  const before = await snap();
  assert.equal((await planner(a.b, a.projectId, { action: 'hashtag-save', group_id: g.id, name: 'Local', tags: '#new #other' })).statusCode, 200);
  assert.equal((await planner(a.b, a.projectId, { action: 'template-save', template_id: t.id, template_name: 'Tip', text: 'New tip words here.', channels: ['facebook'] })).statusCode, 200);
  assert.deepEqual(await snap(), before);
});

test('API key: the library buttons need the write scope (run alone is refused); a write key copies a failed post to a plain draft; the MCP delete really deletes', async () => {
  const a = await tenant('plus-key@example.com');
  const failedId = await failedPost(a.projectId);
  const runKey = await keyFor(a, ['read', 'run']);
  const writeKey = await keyFor(a, ['read', 'run', 'write']);
  const body = (action, params) => ({ project: a.projectId, run: true, confirm: true, action, params });
  for (const [action, params] of [['failed-copy', { post_id: failedId }], ['hashtag-save', { name: 'K', tags: '#k' }], ['template-save', { template_name: 'K', text: 'Key words here.' }], ['view-save', { view_name: 'K', view_query: 'x' }]]) {
    const r = await runKey(body(action, params));
    assert.equal(r.statusCode, 403, `${action} with a run-only key: ${r.statusCode}`);
  }
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=?', [a.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups'), 0);

  const copied = await writeKey(body('failed-copy', { post_id: failedId }));
  assert.equal(copied.statusCode, 200, copied.body.slice(0, 300));
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND status="draft" AND scheduled_at IS NULL', [a.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND status NOT IN ("draft","failed")', [a.projectId]), 0);

  const other = await tenant('plus-key-other@example.com');
  const otherKey = await keyFor(other, ['read', 'run', 'write']);
  const foreign = await otherKey({ project: other.projectId, run: true, confirm: true, action: 'failed-copy', params: { post_id: failedId } });
  assert.equal(foreign.statusCode, 404);

  // The MCP delete tool, sent exactly as the tool builds it (the API's confirm tick arrives as 1, the page's as "yes").
  await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Gone', tags: '#gone' });
  const [g] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  const call = toRestCall('social_hashtag_delete', { project: a.projectId, group_id: g.id, confirm: true });
  const del = await writeKey(call.body);
  assert.equal(del.statusCode, 200, del.body.slice(0, 300));
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 0);
  await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Stay', tags: '#stay' });
  const [g2] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  const bare = await writeKey({ project: a.projectId, run: true, action: 'hashtag-delete', params: { group_id: g2.id } });
  assert.equal(bare.statusCode, 400);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 1);
});
