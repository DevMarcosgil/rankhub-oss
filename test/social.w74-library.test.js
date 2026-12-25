// test/social.w74-library.test.js - GHL parity W7.4: the Social Planner library. Hashtag groups (D-A5-009), post templates
// (D-A5-029) and text search of posts (D-A5-018). Real database; invented names and example.com text only. Nothing here
// reaches a network, and nothing is published: the library only stores words and fills the composer.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const library = await import('../src/social/library.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.social.libraryEnabled = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.social.libraryEnabled = true; });

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
const planner = (b, projectId, payload) => b.post(`/social/planner?format=json&project=${projectId}`, payload);
const page = (b, projectId, qs = '') => b.get(`/social/planner?project=${projectId}${qs ? `&${qs}` : ''}`);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}
async function addProject(t, name) {
  return (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `${name.toLowerCase()}.example`])).insertId;
}
async function userWithRole(t, email, role) {
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role])).insertId;
  return createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
}
const count = async (sql, args) => Number((await q(sql, args))[0].n);

// ---------- hashtag parsing (pure) ----------

test('hashtag groups: the parser strips #, drops repeats, and refuses a bad tag or too many', () => {
  assert.deepEqual(library.parseTags('#Realty, realty  #lexington'), ['Realty', 'lexington']);
  assert.throws(() => library.parseTags('bad tag!'), (e) => e.statusCode === 400);
  assert.throws(() => library.parseTags(''), (e) => e.statusCode === 400);
  const many = Array.from({ length: library.MAX_TAGS + 1 }, (_, i) => `tag${i}`).join(' ');
  assert.throws(() => library.parseTags(many), (e) => e.statusCode === 400);
});

// ---------- the flag ----------

test('the Library tab and its writes are off unless SOCIAL_LIBRARY_ENABLED=1: no tab, a 404, nothing stored', async () => {
  config.social.libraryEnabled = false;
  const a = await tenant('flag-off@example.com');
  const tabs = await page(a.b, a.projectId);
  assert.equal(tabs.statusCode, 200);
  assert.doesNotMatch(tabs.body, /tab=library/);
  const lib = await page(a.b, a.projectId, 'tab=library');
  assert.equal(lib.statusCode, 200);
  assert.doesNotMatch(lib.body, /Hashtag groups/);
  const r1 = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Off', tags: '#off' });
  const r2 = await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Off', text: 'Off words here.', channels: ['facebook'] });
  assert.equal(r1.statusCode, 404);
  assert.equal(r2.statusCode, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups'), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_post_templates'), 0);
});

// ---------- hashtag groups (D-A5-009) ----------

test('hashtag groups: save, see them in the Library tab and in Compose, refuse a duplicate name, delete only in two steps', async () => {
  const a = await tenant('groups@example.com');
  const saved = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Lexington', tags: '#realestate #lexington' });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  const row = await q('SELECT id, tags FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  assert.equal(row.length, 1);
  assert.equal(row[0].tags, '#realestate #lexington');

  const lib = await page(a.b, a.projectId, 'tab=library');
  assert.match(lib.body, /Lexington/);
  assert.match(lib.body, /#realestate #lexington/);

  const compose = await page(a.b, a.projectId, 'tab=compose');
  assert.match(compose.body, /id="hashtag-pick"/);
  assert.match(compose.body, /data-tags="#realestate #lexington"/);

  const dup = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Lexington', tags: '#other' });
  assert.equal(dup.statusCode, 409);

  // Step one: the page names the group and asks. Nothing is deleted yet.
  const ask = await page(a.b, a.projectId, `tab=library&ask=hashtag:${row[0].id}`);
  assert.match(ask.body, /Yes, delete/);
  // Step two without the confirm value is refused, and the row stays.
  const bare = await planner(a.b, a.projectId, { action: 'hashtag-delete', group_id: row[0].id });
  assert.equal(bare.statusCode, 400);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 1);
  // Step two with confirm=yes deletes it.
  const gone = await planner(a.b, a.projectId, { action: 'hashtag-delete', group_id: row[0].id, confirm: 'yes' });
  assert.equal(gone.statusCode, 200, gone.body.slice(0, 300));
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 0);
});

// ---------- post templates (D-A5-029) ----------

test('post templates: save from Compose keeps only the words, title, link and networks, and creates no post', async () => {
  const a = await tenant('templates@example.com');
  const saved = await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Gutter tip', text: 'Check gutters after a storm.', title: 'Gutters', link: 'https://example.com/tips', channels: ['facebook'] });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  const [t] = await q('SELECT id, body, title, link, channels FROM social_post_templates WHERE project_id=?', [a.projectId]);
  assert.equal(t.body, 'Check gutters after a storm.');
  assert.equal(t.title, 'Gutters');
  assert.equal(t.link, 'https://example.com/tips');
  assert.equal(t.channels, 'facebook');
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=?', [a.projectId]), 0, 'saving a template must not schedule or create a post');

  const refusedLink = await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Bad link', text: 'Words here.', link: 'http://example.com/x', channels: ['facebook'] });
  assert.equal(refusedLink.statusCode, 400);
  const refusedNet = await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Bad net', text: 'Words here.', channels: ['myspace'] });
  assert.equal(refusedNet.statusCode, 400);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_post_templates WHERE project_id=?', [a.projectId]), 1);

  const start = await page(a.b, a.projectId, `tab=compose&template=${t.id}`);
  assert.match(start.body, /Check gutters after a storm\./);
  assert.match(start.body, /value="Gutters"/);
  assert.match(start.body, /value="facebook"\s+checked/);
});

test('post templates: delete is two-step, like hashtag groups', async () => {
  const a = await tenant('template-del@example.com');
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Once', text: 'A saved post for one test.', channels: ['facebook'] });
  const [t] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  const ask = await page(a.b, a.projectId, `tab=library&ask=template:${t.id}`);
  assert.match(ask.body, /Yes, delete/);
  const bare = await planner(a.b, a.projectId, { action: 'template-delete', template_id: t.id });
  assert.equal(bare.statusCode, 400);
  const gone = await planner(a.b, a.projectId, { action: 'template-delete', template_id: t.id, confirm: 'yes' });
  assert.equal(gone.statusCode, 200);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_post_templates WHERE project_id=?', [a.projectId]), 0);
});

// ---------- search (D-A5-018) ----------

test('post search: matches the words in this project only, and treats % as text', async () => {
  const a = await tenant('search@example.com');
  const other = await tenant('search-other@example.com');
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?,?,?,?), (?,?,?,?), (?,?,?,?)', [
    a.projectId, 'facebook', 'Storm damage on a Richmond roof', 'draft',
    a.projectId, 'facebook', 'Sale: 100% off gutters this week', 'draft',
    a.projectId, 'facebook', 'Lexington open house on Saturday', 'draft',
  ]);
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?,?,?,?)', [other.projectId, 'facebook', 'Storm damage on a Richmond roof', 'draft']);

  const storm = await page(a.b, a.projectId, 'q=storm');
  assert.equal(storm.statusCode, 200);
  assert.equal((storm.body.match(/Storm damage on a Richmond roof/g) || []).length, 1, 'the other workspace\'s identical post must not appear');
  assert.doesNotMatch(storm.body, /Lexington open house/);

  const pct = await page(a.b, a.projectId, 'q=%25');
  assert.match(pct.body, /100% off gutters/);
  assert.doesNotMatch(pct.body, /Lexington open house/, 'a % typed by the user is a literal character, not a wildcard');
  assert.doesNotMatch(pct.body, /Storm damage/);
});

// ---------- tenant isolation and roles ----------

test('a viewer cannot write the library; another workspace and another project cannot see or change it', async () => {
  const a = await tenant('owner-iso@example.com');
  await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Private', tags: '#privategroup' });
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Private tpl', text: 'Private template words.', channels: ['facebook'] });
  const [g] = await q('SELECT id FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  const [t] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);

  // A viewer of the same workspace reads the page but cannot write.
  const viewer = await userWithRole(a, 'viewer-iso@example.com', 'viewer');
  const vWrite = await planner(viewer, a.projectId, { action: 'hashtag-save', name: 'By viewer', tags: '#viewer' });
  assert.equal(vWrite.statusCode, 403);
  const vDelete = await planner(viewer, a.projectId, { action: 'hashtag-delete', group_id: g.id, confirm: 'yes' });
  assert.equal(vDelete.statusCode, 403);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 1);

  // Another workspace: its own project is fine, but it cannot reach this one.
  const b = await tenant('other-iso@example.com');
  const foreignDelete = await planner(b.b, a.projectId, { action: 'hashtag-delete', group_id: g.id, confirm: 'yes' });
  assert.notEqual(foreignDelete.statusCode, 200);
  const foreignDeleteT = await planner(b.b, b.projectId, { action: 'template-delete', template_id: t.id, confirm: 'yes' });
  assert.equal(foreignDeleteT.statusCode, 404);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_post_templates WHERE project_id=?', [a.projectId]), 1);
  const foreignView = await page(b.b, b.projectId, `tab=library&ask=hashtag:${g.id}`);
  assert.doesNotMatch(foreignView.body, /privategroup|Yes, delete/);
  const foreignStart = await page(b.b, b.projectId, `tab=compose&template=${t.id}`);
  assert.doesNotMatch(foreignStart.body, /Private template words/);

  // Another project in the same workspace: cannot see or change this project's group or template.
  const sibling = await addProject(a, 'Sibling');
  const sibDelete = await planner(a.b, sibling, { action: 'hashtag-delete', group_id: g.id, confirm: 'yes' });
  assert.equal(sibDelete.statusCode, 404);
  const sibView = await page(a.b, sibling, 'tab=library');
  assert.doesNotMatch(sibView.body, /privategroup|Private tpl/);
  const sibStart = await page(a.b, sibling, `tab=compose&template=${t.id}`);
  assert.doesNotMatch(sibStart.body, /Private template words/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 1);
});

// ---------- flag off: the pages are exactly as before (W7.4 review fix) ----------

test('with SOCIAL_LIBRARY_ENABLED unset: no search form, no template row or script tag, and a search or ?template= is ignored', async () => {
  config.social.libraryEnabled = true;
  const a = await tenant('flag-page@example.com');
  await planner(a.b, a.projectId, { action: 'template-save', template_name: 'Off page', text: 'Template words for the off test.', channels: ['facebook'] });
  const [t] = await q('SELECT id FROM social_post_templates WHERE project_id=?', [a.projectId]);
  await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?,?,?,?), (?,?,?,?)', [
    a.projectId, 'facebook', 'Storm damage on a Richmond roof', 'draft',
    a.projectId, 'facebook', 'Lexington open house on Saturday', 'draft',
  ]);
  config.social.libraryEnabled = false;

  const cal = await page(a.b, a.projectId, 'tab=calendar&q=storm');
  assert.equal(cal.statusCode, 200);
  assert.doesNotMatch(cal.body, /Search post text/);
  assert.match(cal.body, /Storm damage on a Richmond roof/, 'a search is ignored with the flag off');
  assert.match(cal.body, /Lexington open house on Saturday/, 'a search is ignored with the flag off');

  const compose = await page(a.b, a.projectId, `tab=compose&template=${t.id}`);
  assert.equal(compose.statusCode, 200);
  assert.doesNotMatch(compose.body, /Save as template/);
  assert.doesNotMatch(compose.body, /template_name/);
  assert.doesNotMatch(compose.body, /social-library\.js/);
  assert.doesNotMatch(compose.body, /Start from a saved post/);
  assert.doesNotMatch(compose.body, /Template words for the off test/, '?template= does nothing with the flag off');
});

test('with the flag on, the search form and the template row are there', async () => {
  const a = await tenant('flag-on-page@example.com');
  const cal = await page(a.b, a.projectId, 'tab=calendar');
  assert.match(cal.body, /Search post text/);
  const compose = await page(a.b, a.projectId, 'tab=compose');
  assert.match(compose.body, /Save as template/);
  assert.match(compose.body, /social-library\.js/);
});

test('hashtag groups: a list longer than the 1000-character column is refused with a 400, and one that fits is saved', async () => {
  const a = await tenant('long-tags@example.com');
  // Each tag is 50 characters. Stored with "#" and spaces, 30 of them make 30*51+29 = 1559 characters.
  const tooLong = Array.from({ length: 30 }, (_, i) => `t${String(i).padStart(2, '0')}${'x'.repeat(47)}`).join(' ');
  const refused = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Too long', tags: tooLong });
  assert.equal(refused.statusCode, 400, refused.body.slice(0, 300));
  assert.match(refused.body, /at most 1000/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]), 0);

  // 19 such tags store as 19*51+18 = 987 characters, which fits.
  const fits = tooLong.split(' ').slice(0, 19).join(' ');
  const saved = await planner(a.b, a.projectId, { action: 'hashtag-save', name: 'Fits', tags: fits });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  const [row] = await q('SELECT CHAR_LENGTH(tags) AS n FROM social_hashtag_groups WHERE project_id=?', [a.projectId]);
  assert.equal(Number(row.n), 987);
});
