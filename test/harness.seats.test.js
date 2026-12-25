// Harness Wave 8c — Seat profiles (HARNESS_SEATS). A seat (a workspace member
// login) gains a harness shape: a profile holding a default role/project, a
// scaffolding-profile name + preference note for the brief's new seat layer, a
// toolkit posture that can only NARROW what the seat's keys grant (dispatch
// intersects key allowlist ∩ posture — widening is mathematically impossible
// at call time, and a stored posture may never exceed the seat's ceiling:
// widen attempts are refused and written to the work log), SOP/Brain
// collection visibility enforced by ABSENCE (hidden collections are simply
// not in the response; a direct fetch 404s like it does not exist), and an
// internal-only theme (customer-facing renders always carry the workspace
// brand). A key binds to a seat through a `seat:<user_id>` entry in its
// existing scopes JSON (the Wave 4 precedent — no migration for the binding);
// the work-log actor stamps seat_user_id beside key_id.
// Run with its own database: TEST_DATABASE_URL=mysql://.../rankhub_test_<name>
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_SEATS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8c';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const S = await import('../src/harness/seats.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const B = await import('../src/harness/brief.js');
const W = await import('../src/harness/worklog.js');
const TAB = await import('../src/harness/tab.js');
const SOPS = await import('../src/harness/sops.js');
const DOCS = await import('../src/harness/brain/documents.js');
const { documentIdentity } = await import('../src/crm/doc-brand-core.js');
const { parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w8c-${seq}@example.com`, password: 'longenough123', workspaceName: `W8C Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w8c-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

async function member(t, role = 'member', tag = '') {
  seq += 1;
  const email = `w8c-seat-${seq}${tag}@example.com`;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, email, hashPassword('longenough123'), `Seat ${seq}`, role]);
  const userId = Number(u.insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [userId, t.workspaceId, role]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { userId, user };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

const ownerActor = (t) => ({ user_id: t.userId, role: 'owner', kind: 'session' });
const seatActor = (m) => ({ user_id: m.userId, role: 'member', kind: 'session' });

async function keyAuth(t, scopes, creator) {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: creator?.userId ?? t.userId, name: 'w8c test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const user = creator ? creator.user : t.user;
  return { auth: { user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id, row };
}

// ---------------- key → seat binding rides the scopes JSON ----------------

test('parseKeyScopes reads seat:<user_id>; composeKeyScopes preserves, sets and clears it', () => {
  const p = K.parseKeyScopes(JSON.stringify(['read', 'run', 'seat:42', 'toolkit:crm']));
  assert.equal(p.seat, 42);
  assert.equal(K.parseKeyScopes(['read']).seat, null);
  const kept = K.composeKeyScopes({ existing: ['read', 'seat:42', 'role:estimator'], scopes: ['read', 'run'] });
  assert.ok(kept.includes('seat:42'), 'seat entry survives a compose that does not own it');
  const set = K.composeKeyScopes({ scopes: ['read'], seat: 7 });
  assert.ok(set.includes('seat:7'));
  const cleared = K.composeKeyScopes({ existing: ['read', 'seat:42'], seat: null });
  assert.ok(!cleared.some((s) => String(s).startsWith('seat:')), 'seat:null clears the binding');
});

// ---------------- profile store: CRUD + permission matrix ----------------

test('profile CRUD: owner writes any seat, a seat writes its own, a seat never writes another seat', async () => {
  const t = await tenant();
  const m = await member(t);
  const m2 = await member(t);
  const saved = await S.saveSeatProfile(t.workspaceId, m.userId, { note: 'Estimator seat. Quotes first, sends never.', profile_name: 'lean', default_project_id: t.projectId }, ownerActor(t));
  assert.equal(saved.user_id, m.userId);
  assert.equal(saved.note, 'Estimator seat. Quotes first, sends never.');
  assert.equal(saved.profile_name, 'lean');
  const read = await S.getSeatProfile(t.workspaceId, m.userId);
  assert.equal(read.default_project_id, t.projectId);
  // the seat edits its own
  const own = await S.saveSeatProfile(t.workspaceId, m.userId, { note: 'Updated by the seat itself.' }, seatActor(m));
  assert.equal(own.note, 'Updated by the seat itself.');
  // a seat editing another seat is refused
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, m2.userId, { note: 'nope' }, seatActor(m)), (e) => e.code === 'seat_forbidden');
  // a seat from another workspace is not a target here at all
  const other = await tenant();
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, other.userId, { note: 'x' }, ownerActor(t)), (e) => e.code === 'not_found');
  // unknown scaffolding profile names are refused, like Wave 4 key profiles
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, m.userId, { profile_name: 'wizard' }, ownerActor(t)), /profile/i);
});

// ---------------- narrow-only: ceiling, refusal + the logged refusal ----------------

test('narrow-only: a posture wider than the ceiling is refused and logged; the owner raising the ceiling is the widening act', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { posture_ceiling: ['toolkit:field', 'toolkit:crm'] }, ownerActor(t));
  // the seat narrows within the ceiling — fine
  const narrowed = await S.saveSeatProfile(t.workspaceId, m.userId, { posture: ['toolkit:crm'] }, seatActor(m));
  assert.deepEqual(narrowed.posture, ['toolkit:crm']);
  // the seat tries to widen past the ceiling — refused, and the refusal is in the work log
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, m.userId, { posture: ['toolkit:crm', 'toolkit:books'] }, seatActor(m)), (e) => e.code === 'seat_widen_refused');
  const entries = await W.listEntries(t.workspaceId, { state: 'refused' });
  const refusal = entries.find((e) => e.tool === 'harness/seats');
  assert.ok(refusal, 'the widen refusal is written to the work log');
  assert.equal(refusal.actor?.seat_user_id, m.userId, 'the refusal names the seat that tried to widen');
  // the stored posture did not move
  assert.deepEqual((await S.getSeatProfile(t.workspaceId, m.userId)).posture, ['toolkit:crm']);
  // even the owner cannot slip a posture past the ceiling without raising it first
  await assert.rejects(() => S.saveSeatProfile(t.workspaceId, m.userId, { posture: ['toolkit:books'] }, ownerActor(t)), (e) => e.code === 'seat_widen_refused');
  const raised = await S.saveSeatProfile(t.workspaceId, m.userId, { posture_ceiling: ['toolkit:field', 'toolkit:crm', 'toolkit:books'], posture: ['toolkit:books'] }, ownerActor(t));
  assert.deepEqual(raised.posture, ['toolkit:books']);
});

test('posture math: entries are key-allowlist shaped (toolkit grant, tool grant, null = no narrowing)', () => {
  assert.equal(S.postureAllowsTool(null, 'books/home'), true);
  assert.equal(S.postureAllowsTool(['toolkit:crm'], 'crm/contacts'), true);
  assert.equal(S.postureAllowsTool(['toolkit:crm'], 'books/home'), false);
  assert.equal(S.postureAllowsTool(['tool:books/alerts'], 'books/alerts'), true);
  assert.equal(S.postureAllowsTool(['tool:books/alerts'], 'books/home'), false);
  assert.equal(S.postureAllowsTool([], 'books/home'), false, 'an explicitly empty posture allows nothing');
});

// ---------------- dispatch: the intersection is the law ----------------

test('dispatch intersection: in key scope but postured out 404s; in posture but out of key scope 404s', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { posture_ceiling: ['toolkit:crm', 'toolkit:books'], posture: ['toolkit:crm'] }, ownerActor(t));
  // key with NO allowlist, bound to the seat: the posture alone narrows it
  const bound = await keyAuth(t, ['read', 'run', 'write', `seat:${m.userId}`], m);
  const crm = await runTool({ auth: bound.auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } });
  assert.equal(crm.status, 200);
  const books = await runTool({ auth: bound.auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } });
  assert.equal(books.status, 404);
  assert.equal(books.body.error, 'unknown_tool', 'postured-out reads as an unknown tool — existence is not leaked');
  // key allowlist books-only, bound to the same seat (posture crm): both directions refuse
  const booksKey = await keyAuth(t, ['read', 'run', 'write', 'toolkit:books', `seat:${m.userId}`], m);
  assert.equal((await runTool({ auth: booksKey.auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } })).status, 404, 'in key scope but postured out');
  assert.equal((await runTool({ auth: booksKey.auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } })).status, 404, 'in posture but out of key scope');
  // an unbound key in the same workspace is untouched by the seat's posture
  const free = await keyAuth(t, ['read', 'run', 'write']);
  assert.equal((await runTool({ auth: free.auth, toolkit: 'books', slug: 'home', args: { project: t.projectId } })).status, 200);
});

test('seat-bound key calls stamp seat_user_id beside key_id on the work-log actor; the chain still verifies', async () => {
  const t = await tenant();
  const m = await member(t);
  const bound = await keyAuth(t, ['read', 'run', 'write', `seat:${m.userId}`], m);
  await runTool({ auth: bound.auth, toolkit: 'crm', slug: 'contacts', args: { project: t.projectId } });
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const e = entries.find((x) => x.tool === 'crm/contacts');
  assert.ok(e, 'the call is logged');
  assert.equal(e.actor?.key_id, bound.keyId);
  assert.equal(e.actor?.seat_user_id, m.userId);
  const chain = await W.verifyChain(t.workspaceId);
  assert.equal(chain.ok, true, 'the additive actor field leaves the hash chain verifiable');
});

// ---------------- the brief's seat layer ----------------

test('brief seat layer: key override beats seat, seat beats workspace; the seat note rides along', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { profile_name: 'lean', note: 'Quotes first.' }, ownerActor(t));
  const bound = await keyAuth(t, ['read', `seat:${m.userId}`], m);
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: bound.auth });
  assert.equal(brief.snapshot.profile, 'lean');
  assert.equal(brief.snapshot.profile_source, 'seat');
  assert.equal(brief.seat?.user_id, m.userId);
  assert.equal(brief.seat?.note, 'Quotes first.');
  // a key-level profile override still wins over the seat layer
  const keyed = await keyAuth(t, ['read', 'profile:guided', `seat:${m.userId}`], m);
  const brief2 = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: keyed.auth });
  assert.equal(brief2.snapshot.profile, 'guided');
  assert.equal(brief2.snapshot.profile_source, 'key');
});

test('brief with no seat profile carries no seat block (the pre-8c shape)', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t, ['read']);
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth });
  assert.equal(brief.seat, undefined);
  assert.notEqual(brief.snapshot.profile_source, 'seat');
  assert.equal(brief.snapshot.seat_user_id, undefined);
});

// ---------------- visibility by absence ----------------

test('visibility by absence: hidden SOP/Brain collections are not in the list and 404 on direct fetch', async () => {
  const t = await tenant();
  const m = await member(t);
  await SOPS.publishSop(t.workspaceId, t.projectId, { slug: 'roof-tear-off', title: 'Roof tear-off', description: 'How we tear off', body_md: 'Tear off in squares. Membrane underlayment first.' }, { updatedBy: `user:${t.userId}` });
  await DOCS.createDocument(t.workspaceId, { projectId: t.projectId, collection: 'knowledge', slug: 'warranty-terms', title: 'Warranty terms', bodyMd: 'Our warranty covers workmanship for one year. Membrane details inside.' });
  await S.saveSeatProfile(t.workspaceId, m.userId, { brain_collections: ['knowledge'], sop_collections: [] }, ownerActor(t));
  const bound = await keyAuth(t, ['read', `seat:${m.userId}`], m);
  // brain search: the knowledge doc is findable, the procedures (SOP) doc is absent
  const search = await runTool({ auth: bound.auth, toolkit: 'harness', slug: 'brain-search', args: { project: t.projectId, params: { query: 'Membrane' } } });
  assert.equal(search.status, 200);
  const collections = (search.body.results || []).map((r) => r.provenance?.collection || r.document?.collection || r.collection);
  assert.ok(!collections.includes('procedures'), 'procedures chunks are absent for this seat');
  // SOP list: empty for this seat — absent, not error-walled
  const list = await runTool({ auth: bound.auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.sops, []);
  // direct fetch of the hidden SOP: the same 404 shape as a SOP that does not exist
  const got = await runTool({ auth: bound.auth, toolkit: 'harness', slug: 'sop-get', args: { project: t.projectId, params: { slug: 'roof-tear-off' } } });
  assert.equal(got.status, 404);
  // the owner (no seat profile) still sees everything
  const ownerKey = await keyAuth(t, ['read']);
  const ownerList = await runTool({ auth: ownerKey.auth, toolkit: 'harness', slug: 'sop-list', args: { project: t.projectId } });
  assert.equal(ownerList.body.sops.length, 1);
  const ownerSearch = await runTool({ auth: ownerKey.auth, toolkit: 'harness', slug: 'brain-search', args: { project: t.projectId, params: { query: 'Membrane' } } });
  assert.ok((ownerSearch.body.results || []).length >= 1, 'unrestricted search still finds the SOP body chunks');
});

// ---------------- theme: internal only ----------------

test('seat theme applies to internal surfaces only; customer-facing identity is the workspace brand', async () => {
  const t = await tenant();
  const m = await member(t);
  const saved = await S.saveSeatProfile(t.workspaceId, m.userId, { theme: { accent: '#b91c1c', dark: true } }, ownerActor(t));
  assert.deepEqual(S.themeForSurface(saved, 'internal'), { accent: '#b91c1c', dark: true });
  assert.equal(S.themeForSurface(saved, 'customer'), null, 'a seat theme never reaches a customer-facing surface');
  const identity = documentIdentity({ workspaceBrand: { accent: '#1f3a5f', legal_name: 'Acme Roofing LLC' }, settings: {}, snapshot: {} });
  const flat = JSON.stringify(identity);
  assert.ok(!flat.includes('#b91c1c'), 'the customer-facing document identity carries no seat accent');
});

// ---------------- tenant isolation + the tab section ----------------

test('tenant isolation: another workspace’s seats are invisible (null / not_found / absent)', async () => {
  const a = await tenant();
  const b = await tenant();
  const m = await member(a);
  await S.saveSeatProfile(a.workspaceId, m.userId, { note: 'A only' }, ownerActor(a));
  assert.equal(await S.getSeatProfile(b.workspaceId, m.userId), null);
  await assert.rejects(() => S.saveSeatProfile(b.workspaceId, m.userId, { note: 'x' }, ownerActor(b)), (e) => e.code === 'not_found');
  const seatsB = await S.listSeats(b.workspaceId);
  assert.ok(!seatsB.some((s) => s.user_id === m.userId), 'workspace B’s seat list has no trace of workspace A’s seat');
});

test('tab assembler: the Seats section lists seats with profiles and bound keys', async () => {
  const t = await tenant();
  const m = await member(t);
  await S.saveSeatProfile(t.workspaceId, m.userId, { posture_ceiling: ['toolkit:crm'], posture: ['toolkit:crm'] }, ownerActor(t));
  await keyAuth(t, ['read', `seat:${m.userId}`], m);
  const tab = await TAB.assembleTab({ workspaceId: t.workspaceId, projectId: t.projectId, auth: { user: t.user, workspace: t.workspace, kind: 'session' } });
  assert.equal(tab.seats?.available, true);
  const row = tab.seats.seats.find((s) => s.user_id === m.userId);
  assert.ok(row, 'the member seat is listed');
  assert.deepEqual(row.profile.posture, ['toolkit:crm']);
  assert.equal(row.bound_keys.length, 1, 'the seat-bound key is listed on the seat');
});
