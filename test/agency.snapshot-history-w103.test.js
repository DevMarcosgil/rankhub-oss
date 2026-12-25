// test/agency.snapshot-history-w103.test.js - GHL parity W10.3: snapshot version history (D-A6-054, flag CRM_AGENCY_SNAPSHOT_HISTORY)
// and share link types (GHL-803, flag CRM_AGENCY_LINK_TYPES). Both flags are switched per test. Covered: a version is written
// only with the flag on; what a version added, removed or changed; which account runs which version; an email-addressed link
// loads only for that address; an agency-only link does not load into a sub-account; a sub-account link does not load into the
// agency; a refused load spends no use; another agency sees no history; with the flags off the page and the link response are
// the ones main had. Needs MariaDB. Every name, email and domain is a fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub, seedConfig, JSON_H } from './agency.helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const snaps = await import('../src/agency/snapshots.js');
const { serverSecret } = await import('../src/auth.js');

const FLAGS = { history: config.crm.agencySnapshotHistory, links: config.crm.agencyLinkTypes };
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.agencySnapshotHistory = FLAGS.history; config.crm.agencyLinkTypes = FLAGS.links; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.agencySnapshotHistory = false; config.crm.agencyLinkTypes = false; await resetTables(); });

const setFlags = (on) => { config.crm.agencySnapshotHistory = on; config.crm.agencyLinkTypes = on; };

async function setup(email = 'a@example.com', seed = true) {
  const a = await tenant(app, email, { agencyOn: true });
  if (seed) await seedConfig(a.workspaceId, a.projectId); // seeds fixed tokens, so one seeded agency per test
  const sub = await newSub(a, 'Acme Roofing');
  const snap = (await a.post('/agency/snapshots', { name: 'Roofer starter', description: 'Setup', project_id: a.projectId })).json();
  return { a, sub, snap };
}

test('history: nothing is written with the flag off, and the first save is version 1 with the flag on', async () => {
  const { snap } = await setup('a@example.com', false);
  assert.equal((await q('SELECT COUNT(*) AS n FROM agency_snapshot_versions WHERE snapshot_id = ?', [snap.id]))[0].n, 0, 'flag off writes no version');
  setFlags(true);
  const { a, snap: s2 } = await setup('a1@example.com');
  const rows = await q('SELECT version FROM agency_snapshot_versions WHERE snapshot_id = ? ORDER BY version', [s2.id]);
  assert.deepEqual(rows.map((r) => Number(r.version)), [1]);
  const h = await snaps.snapshotVersions(a.workspaceId, s2.id, a.user);
  assert.equal(h.current, 1);
  assert.deepEqual(h.versions[0].diff.added.pipelines, ['pipeline:Roof leads']);
  assert.equal(h.versions[0].diff.removed.pipelines, undefined);
});

test('history: a new version lists what it added, removed and changed, by name, and the content of items is never stored', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  // Add a pipeline and rename a tag colour, then re-read the source as version 2.
  await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)", [a.workspaceId, a.projectId, 'Storm repairs']);
  await q("UPDATE crm_tag_colors SET color = 'blue' WHERE workspace_id = ? AND project_id = ? AND tag = 'hot'", [a.workspaceId, a.projectId]);
  const r = await a.post(`/agency/snapshots/${snap.id}/refresh`, {});
  assert.equal(r.statusCode, 200, r.body);
  const h = await snaps.snapshotVersions(a.workspaceId, snap.id, a.user);
  assert.equal(h.current, 2);
  const v2 = h.versions.find((v) => v.version === 2);
  assert.ok(v2.diff.added.pipelines.includes('pipeline:Storm repairs'), JSON.stringify(v2.diff));
  assert.ok(v2.diff.changed.fields.some((k) => k.startsWith('crm_tag_colors:hot')), JSON.stringify(v2.diff));
  // Removing an item shows as removed in the next version.
  await q('DELETE FROM crm_pipelines WHERE workspace_id = ? AND project_id = ? AND name = ?', [a.workspaceId, a.projectId, 'Storm repairs']);
  await a.post(`/agency/snapshots/${snap.id}/refresh`, {});
  const h3 = await snaps.snapshotVersions(a.workspaceId, snap.id, a.user);
  assert.ok(h3.versions.find((v) => v.version === 3).diff.removed.pipelines.includes('pipeline:Storm repairs'));
  // No item content (the colour, the label, the customer) is in the stored history.
  const raw = (await q('SELECT items FROM agency_snapshot_versions WHERE snapshot_id = ?', [snap.id])).map((x) => x.items).join('\n');
  for (const marker of ['Jane Customer', 'jane.customer@example.com', 'Thanks for calling', '555-0199-PRIVATE', 'Secret price list item']) assert.ok(!raw.includes(marker), `${marker} must not be in the history`);
  assert.ok(!raw.includes('"blue"') && !raw.includes('"red"'), 'colours are hashed, not stored');
});

test('history: the account that loaded an old version is shown as behind, and synced counts the loads', async () => {
  setFlags(true);
  const { a, sub, snap } = await setup();
  const load = await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id });
  assert.equal(load.statusCode, 200, load.body);
  await a.post(`/agency/snapshots/${snap.id}/refresh`, {});
  const h = await snaps.snapshotVersions(a.workspaceId, snap.id, a.user);
  const t = h.targets.find((x) => x.workspace_id === Number(sub.id));
  assert.ok(t, JSON.stringify(h.targets));
  assert.equal(t.version, 1);
  assert.equal(t.behind, true);
  assert.equal(h.versions.find((v) => v.version === 1).synced, 1);
  const page = await a.b.get('/agency?tab=snapshots');
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('Version history'), 'panel shows with the flag on');
  assert.ok(page.body.includes('behind v2'), 'the account behind is named');
});

test('history: another agency cannot read this snapshot history', async () => {
  setFlags(true);
  const { snap } = await setup();
  const other = await tenant(app, 'b@example.com', { agencyOn: true });
  await assert.rejects(() => snaps.snapshotVersions(other.workspaceId, snap.id, other.user), (e) => e.status === 404);
  const r = await other.b.get(`/agency?tab=snapshots`);
  assert.ok(!r.body.includes('Roofer starter'), 'the other agency does not see the snapshot');
});

test('flag off: the snapshots page and the link response have none of the new fields', async () => {
  const { a, snap } = await setup();
  const page = await a.b.get('/agency?tab=snapshots');
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('Version history'));
  assert.ok(!page.body.includes('name="audience"'));
  assert.ok(!page.body.includes('Who the link is for'));
  const res = await a.post(`/agency/snapshots/${snap.id}/links`, { expires_days: 7, audience: 'email', email: 'x@example.com' });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.ok(!('audience' in body), 'no audience key with the flag off');
  const row = await one('SELECT audience, audience_hash FROM agency_snapshot_links WHERE id = ?', [body.id]);
  assert.equal(row.audience, 'anyone');
  assert.equal(row.audience_hash, null);
});

test('link types: an email link refuses every other address, and loads for the one it names', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const b = await tenant(app, 'partner@example.com', { agencyOn: true });
  await q('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [b.userId]);
  const bad = await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'not-an-email' });
  assert.equal(bad.statusCode, 400);
  const link = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'Partner@Example.com' })).json();
  assert.equal(link.audience, 'email');
  const row = await one('SELECT audience_hash FROM agency_snapshot_links WHERE id = ?', [link.id]);
  assert.ok(!String(row.audience_hash).includes('@'), 'the address itself is not stored');
  const preview = await app.inject({ method: 'GET', url: `/share/snapshot/${link.token}` });
  assert.ok(!preview.body.includes('partner@example.com'), 'the address is not shown to a visitor');
  const wrong = await a.b.post(`/share/snapshot/${link.token}/load`, { project_id: a.projectId }, JSON_H);
  assert.equal(wrong.statusCode, 403, wrong.body);
  const used = await one('SELECT uses FROM agency_snapshot_links WHERE id = ?', [link.id]);
  assert.equal(Number(used.uses), 0, 'a refused load spends no use');
  const right = await b.b.post(`/share/snapshot/${link.token}/load`, { project_id: b.projectId }, JSON_H);
  assert.equal(right.statusCode, 200, right.body);
});

test('link types: an agency-only link loads into the agency, not into another agency; a sub-account link not into the agency', async () => {
  setFlags(true);
  const { a, sub, snap } = await setup();
  const other = await tenant(app, 'other@example.com', { agencyOn: true });
  const agencyLink = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'agency' })).json();
  const outside = await other.b.post(`/share/snapshot/${agencyLink.token}/load`, { project_id: other.projectId }, JSON_H);
  assert.equal(outside.statusCode, 403, outside.body);
  const inside = await a.b.post(`/share/snapshot/${agencyLink.token}/load`, { project_id: a.projectId }, JSON_H);
  assert.equal(inside.statusCode, 200, inside.body);
  const subLink = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'sub_account' })).json();
  const notSub = await a.b.post(`/share/snapshot/${subLink.token}/load`, { project_id: a.projectId }, JSON_H);
  assert.equal(notSub.statusCode, 403, 'the agency itself is not a sub-account of itself');
  const subOwner = await addUser(app, sub.id, 'subowner@example.com', 'owner'); // an owner of the sub-account itself
  const intoSub = await subOwner.post(`/share/snapshot/${subLink.token}/load`, { project_id: sub.project_id }, JSON_H);
  assert.equal(intoSub.statusCode, 200, intoSub.body);
});

test('link types: an invalid audience is refused, and a viewer cannot make a link', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const weird = await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'everyone' });
  assert.equal(weird.statusCode, 400);
  const viewer = await addUser(app, a.workspaceId, 'viewer@example.com', 'viewer');
  const denied = await viewer.post(`/agency/snapshots/${snap.id}/links`, { audience: 'anyone' });
  assert.notEqual(denied.statusCode, 200, 'a viewer cannot share');
});

test('link types: the page shows the audience choice with the flag on, and the links show who each is for', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'agency' });
  const page = await a.b.get('/agency?tab=snapshots');
  assert.ok(page.body.includes('name="audience"'));
  assert.ok(page.body.includes('agency account only'));
  void snap;
});

test('a restriction set with the flag on holds when the flag is turned off', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const other = await tenant(app, 'elsewhere@example.com', { agencyOn: true });
  await q('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [other.userId]);
  const partner = await tenant(app, 'partner2@example.com', { agencyOn: true });
  await q('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [partner.userId]);
  const agencyLink = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'agency' })).json();
  const emailLink = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'partner2@example.com' })).json();
  setFlags(false); // the owner turns the feature off afterwards
  const wrongWs = await other.b.post(`/share/snapshot/${agencyLink.token}/load`, { project_id: other.projectId }, JSON_H);
  assert.equal(wrongWs.statusCode, 403, 'agency-only still refused with the flag off');
  const wrongMail = await a.b.post(`/share/snapshot/${emailLink.token}/load`, { project_id: a.projectId }, JSON_H);
  assert.equal(wrongMail.statusCode, 403, 'one-email still refused for another address with the flag off');
  const rightMail = await partner.b.post(`/share/snapshot/${emailLink.token}/load`, { project_id: partner.projectId }, JSON_H);
  assert.equal(rightMail.statusCode, 200, rightMail.body);
  void snap;
});

test('one-email link: a login whose address is not verified is refused and told to verify', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const b = await tenant(app, 'unverified@example.com', { agencyOn: true });
  await q('UPDATE users SET email_verified_at = NULL WHERE id = ?', [b.userId]);
  const link = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'unverified@example.com' })).json();
  const r = await b.b.post(`/share/snapshot/${link.token}/load`, { project_id: b.projectId }, JSON_H);
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().error, 'email_unverified');
  assert.match(r.json().message, /Verify your email/);
  await q('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [b.userId]);
  const ok = await b.b.post(`/share/snapshot/${link.token}/load`, { project_id: b.projectId }, JSON_H);
  assert.equal(ok.statusCode, 200, ok.body);
});

test('one-email link: the stored value is a keyed HMAC of the address, not a bare hash', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const link = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'Keyed@Example.com' })).json();
  const row = await one('SELECT audience_hash FROM agency_snapshot_links WHERE id = ?', [link.id]);
  const plain = createHash('sha256').update('keyed@example.com').digest('hex');
  const keyed = createHmac('sha256', serverSecret()).update('snapshot-link-email:keyed@example.com').digest('hex');
  assert.equal(row.audience_hash, keyed);
  assert.notEqual(row.audience_hash, plain, 'a guessed address cannot be checked against the stored value without the secret');
});

test('history: two refreshes at the same moment record two versions, in order', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const agency = { id: a.workspaceId };
  await Promise.all([snaps.refreshSnapshot(agency, a.user, snap.id), snaps.refreshSnapshot(agency, a.user, snap.id)]);
  const rows = await q('SELECT version FROM agency_snapshot_versions WHERE snapshot_id = ? ORDER BY version', [snap.id]);
  assert.deepEqual(rows.map((r) => Number(r.version)), [1, 2, 3]);
  assert.equal(Number((await one('SELECT version FROM agency_snapshots WHERE id = ?', [snap.id])).version), 3);
});

test('history: past 200 detailed versions a new version is a summary row, and nothing already stored is deleted', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const values = [];
  for (let i = 0; i < 200; i += 1) values.push(`(${a.workspaceId}, ${snap.id}, ${1000 + i}, '{}', '{}', NULL)`);
  await q(`INSERT INTO agency_snapshot_versions (workspace_id, snapshot_id, version, counts, items, created_by) VALUES ${values.join(',')}`);
  const before = Number((await one('SELECT COUNT(*) AS n FROM agency_snapshot_versions WHERE snapshot_id = ?', [snap.id])).n);
  const r = await a.post(`/agency/snapshots/${snap.id}/refresh`, {});
  assert.equal(r.statusCode, 200, r.body);
  const after = Number((await one('SELECT COUNT(*) AS n FROM agency_snapshot_versions WHERE snapshot_id = ?', [snap.id])).n);
  assert.equal(after, before + 1, 'one row added, none removed');
  const v2 = await one('SELECT items FROM agency_snapshot_versions WHERE snapshot_id = ? AND version = 2', [snap.id]);
  assert.equal(v2.items, null, 'past the cap the item detail is not stored');
  const v1 = await one('SELECT items FROM agency_snapshot_versions WHERE snapshot_id = ? AND version = 1', [snap.id]);
  assert.notEqual(v1.items, null, 'the first version keeps its detail');
  const h = await snaps.snapshotVersions(a.workspaceId, snap.id, a.user);
  assert.ok(h.versions.length > 0, 'the panel still loads');
});

test('history: an admin without the share or create tick cannot see it; with the tick it can', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const adm = await addUser(app, a.workspaceId, 'admin-no-tick@example.com', 'admin');
  const actor = { id: adm.userId, role: 'admin' };
  await assert.rejects(() => snaps.snapshotVersions(a.workspaceId, snap.id, actor), (e) => e.status === 403);
  const page = await adm.b.get('/agency?tab=snapshots');
  assert.ok(!page.body.includes('Version history'), 'the panel is not shown to an admin without the tick');
  await snaps.setPerms(a.workspaceId, adm.userId, { can_create: false, can_share: true, can_load: false });
  const h = await snaps.snapshotVersions(a.workspaceId, snap.id, actor);
  assert.equal(h.current, 1);
});

test('share load: a link is limited per link after 20 attempts in 15 minutes, and the 21st is refused as rate limited', async () => {
  setFlags(true);
  const { a, snap } = await setup();
  const link = (await a.post(`/agency/snapshots/${snap.id}/links`, { audience: 'email', email: 'nobody@example.com' })).json();
  let last = null;
  for (let i = 0; i < 21; i += 1) last = await a.b.post(`/share/snapshot/${link.token}/load`, { project_id: a.projectId }, JSON_H);
  assert.equal(last.statusCode, 429, last.body);
  assert.equal(last.json().error, 'rate_limited');
});
