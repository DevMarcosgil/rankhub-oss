// Public business profile pages (/pros/<domain>/): the free in-house replacement for paid vendor
// profiles. A project's profile is owner-edited in BOTH shells (Classic /settings/profile and ROS
// /ros/settings/profile), stays dark until the owner flips public_enabled on, and then renders a
// benefits-led public page (ProfessionalService JSON-LD, canonical, OG) with NO prices and NO
// review counts/stars the project does not actually have. Needs MariaDB on its own database.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { normalizeDomain, parseServices } = await import('../src/profiles.js');

let app, a, b, projectA, projectB, memberA;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  a = await createWorkspaceWithOwner({ name: 'A', email: 'pros-a@example.com', password: 'owner-secret-123', workspaceName: 'Pros A', plan: 'agency' });
  b = await createWorkspaceWithOwner({ name: 'B', email: 'pros-b@example.com', password: 'owner-secret-123', workspaceName: 'Pros B', plan: 'free' });
  const pa = await q('INSERT INTO projects (workspace_id, name, domain, location_name) VALUES (?,?,?,?)', [a.workspaceId, 'Alpha Consulting', 'pros-a.example.com', 'Richmond, KY']);
  projectA = Number(pa.insertId);
  const pb = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [b.workspaceId, 'Beta Services', 'pros-b.example.com']);
  projectB = Number(pb.insertId);
  const m = await q("INSERT INTO users (workspace_id, email, name, role, password_hash) VALUES (?,?,?,'member','x')", [a.workspaceId, 'member-a@example.com', 'Member A']);
  memberA = { userId: Number(m.insertId), workspaceId: a.workspaceId };
});

test('domain + services helpers normalize what owners type', skip, () => {
  assert.equal(normalizeDomain('https://www.Example.com/'), 'example.com');
  assert.equal(normalizeDomain('WWW.Example.com'), 'example.com');
  assert.equal(normalizeDomain(' example.com '), 'example.com');
  assert.deepEqual(parseServices('One\nTwo\n\n Three '), ['One', 'Two', 'Three']);
  assert.deepEqual(parseServices('["A","B"]'), ['A', 'B']);
  assert.deepEqual(parseServices([' A ', '']), ['A']);
  assert.deepEqual(parseServices(null), []);
});

test('public page is 404 until the owner enables the profile', skip, async () => {
  const anon = await app.inject({ method: 'GET', url: '/pros/pros-a.example.com/' });
  assert.equal(anon.statusCode, 404, anon.body.slice(0, 200));
  // A profile row that exists but is not public is still a 404, and so is another workspace's domain.
  await q('INSERT INTO project_profiles (workspace_id, project_id, tagline, public_enabled) VALUES (?,?,?,0)', [a.workspaceId, projectA, 'Draft tagline']);
  const draft = await app.inject({ method: 'GET', url: '/pros/pros-a.example.com/' });
  assert.equal(draft.statusCode, 404);
  const missing = await app.inject({ method: 'GET', url: '/pros/no-such-business.example.com/' });
  assert.equal(missing.statusCode, 404);
});

test('classic editor: owner saves + enables, page goes live with schema and no prices or stars', skip, async () => {
  const browser = createBrowser(app, { cookie: cookieFor(a) });
  const page = await browser.get('/settings/profile');
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  assert.match(page.body, /Alpha Consulting/);

  const save = await browser.post(`/settings/profile/${projectA}`, {
    tagline: 'More booked jobs, less paperwork',
    description: 'Alpha installs the system it runs its own crews on.',
    services: 'AI consulting for contractors\nReview Engine',
    service_area: 'Richmond & Lexington, KY',
    phone: '(555) 010-0100',
    public_enabled: '1',
  });
  assert.equal(save.statusCode, 302, save.body.slice(0, 200));

  const pub = await app.inject({ method: 'GET', url: '/pros/pros-a.example.com/' });
  assert.equal(pub.statusCode, 200, pub.body.slice(0, 300));
  assert.match(pub.body, /Alpha Consulting/);
  assert.match(pub.body, /More booked jobs, less paperwork/);
  assert.match(pub.body, /AI consulting for contractors/);
  assert.match(pub.body, /Richmond &amp; Lexington, KY|Richmond & Lexington, KY/);
  assert.match(pub.body, /"@type": ?"ProfessionalService"/);
  assert.match(pub.body, /rel="canonical" href="[^"]*\/pros\/pros-a\.example\.com\/"/);
  assert.match(pub.body, /property="og:title"/);
  assert.match(pub.body, /href="tel:\+15550100100"/);
  assert.doesNotMatch(pub.body, /\$\s?\d/); // no prices anywhere on the human layer
  assert.doesNotMatch(pub.body, /[★☆]/); // no star glyphs: this business has no reviews on record
  assert.doesNotMatch(pub.body, /\d+\s+reviews/i);

  // The www. spelling of the same domain resolves to the same profile.
  const www = await app.inject({ method: 'GET', url: '/pros/www.pros-a.example.com/' });
  assert.equal(www.statusCode, 200);
});

test('classic editor: a member cannot save, and workspace B cannot touch workspace A\'s profile', skip, async () => {
  const member = createBrowser(app, { cookie: cookieFor(memberA) });
  const asMember = await member.post(`/settings/profile/${projectA}`, { tagline: 'Nope', public_enabled: '1' });
  assert.equal(asMember.statusCode, 403, asMember.body.slice(0, 200));

  const other = createBrowser(app, { cookie: cookieFor(b) });
  const cross = await other.post(`/settings/profile/${projectA}`, { tagline: 'Hijack', public_enabled: '1' });
  assert.equal(cross.statusCode, 404, cross.body.slice(0, 200));

  const rows = await q('SELECT * FROM project_profiles WHERE project_id = ?', [projectA]);
  assert.equal(rows.length, 0);
});

test('ROS editor: same fields, same toggle, owner only', skip, async () => {
  const browser = createBrowser(app, { cookie: cookieFor(a) });
  const page = await browser.get(`/ros/settings/profile?project=${projectA}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  assert.match(page.body, /Alpha Consulting/);

  const save = await browser.post(`/ros/settings/profile?project=${projectA}`, {
    tagline: 'Saved from ROS',
    description: 'Edited in the ROS shell.',
    services: 'Fractional AI Officer',
    service_area: 'Lexington, KY',
    phone: '',
    public_enabled: '1',
  });
  assert.equal(save.statusCode, 303, save.body.slice(0, 200));

  const pub = await app.inject({ method: 'GET', url: '/pros/pros-a.example.com' });
  assert.equal(pub.statusCode, 200, pub.body.slice(0, 200));
  assert.match(pub.body, /Saved from ROS/);
  assert.match(pub.body, /Fractional AI Officer/);

  const member = createBrowser(app, { cookie: cookieFor(memberA) });
  const asMember = await member.get(`/ros/settings/profile?project=${projectA}`);
  assert.equal(asMember.statusCode, 403);
});
