// test/field.sub-bids.test.js — Field sub bidding (migration 246): hashed tokens, the no-login bid page, leveling from real rows,
// award -> price-free work order, the outbound-email gate and tenant isolation. Real app, real test database.
// MUST-FAIL fixtures: an unknown / malformed / revoked / regenerated token is a 404, another package's photo is a 404 on this token,
// a bid after close or past due is refused, a not-cleared sub cannot be awarded without the override, tenant B cannot touch tenant A.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-subbid-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp, redactUrl } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const sb = await import('../src/field/sub-bids.js');
const { hashBidToken } = await import('../src/field/sub-bids-core.js');
const wo = await import('../src/field/work-orders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId };
}
const tokenOf = (link) => /\/share\/bid\/([a-f0-9]{32})$/.exec(link)?.[1];
const ITEMS = 'Remove existing roof and haul away\nInstall new TPO membrane\nReplace flashing\nALT: Upgrade to 80 mil';
async function jobWithPhoto(t, { address = ADDRESS } = {}) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=? AND workspace_id=? AND project_id=?', [37.7479, -84.2947, job.id, t.scope.workspaceId, t.scope.projectId]);
  const ph = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'before', caption: 'Ponding at the drain', thumb: JPEG, mime: 'image/jpeg', taken_at: '2026-10-01T10:00:00' });
  return { job, photoId: ph.id };
}
async function vendor(t, { name, coi = '2099-12-31', w9 = true }) {
  let docId = 0;
  if (w9) docId = Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,NULL,?,'application/pdf',1024,?,?,'team')", [t.scope.workspaceId, t.scope.projectId, `${name}-w9.pdf`, 'b'.repeat(64), `fixture/${t.pid}/${name}-w9.pdf`])).insertId);
  const r = await q('INSERT INTO books_vendors (workspace_id, project_id, name, coi_expires_on, w9_document_id) VALUES (?,?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, name, coi, docId]);
  return r.insertId;
}
async function sub(t, name, extra = {}) { return (await sb.saveSub(t.scope, { name, company: `${name} Roofing`, email: `${name.toLowerCase()}@subs.example`, trades: 'roofing', ...extra })).id; }
async function pkgFor(t, jobId, over = {}) { return (await sb.createPackage(t.scope, { job_id: jobId, title: 'Flat roof tear-off and TPO', trade: 'roofing', description: 'Replace the flat roof over the garage', how_to: 'Work 8 to 4, protect the siding', terms: 'COI before start. Net 15.', items: ITEMS, due_at: '2099-01-01T09:00', ...over })).id; }
const items = async (t, pkgId) => (await sb.readPackage(t.scope, pkgId, { money: true })).items;
const inviteOne = async (t, pkgId, subId, opts) => { const r = await sb.inviteSubs(t.scope, { package_id: pkgId, sub_ids: [subId] }, opts); return { ...r.invites[0], token: tokenOf(r.invites[0].link) }; };
const bidForm = (its, over = {}) => { const f = { base_bid: '9500', lead_time_days: '7', note: 'Includes dumpster' }; for (const i of its.filter((x) => x.kind === 'base')) f[`inc_${i.id}`] = '1'; return { ...f, ...over }; };
const NO_SEND = { send: async () => { throw new Error('mail must not be sent'); } };

test('an invite stores only the SHA-256 of its token and the link works once issued', async () => {
  const t = await tenant('hash@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id); const s1 = await sub(t, 'Alpha');
  const inv = await inviteOne(t, pkg, s1, NO_SEND);
  assert.match(inv.token, /^[a-f0-9]{32}$/);
  const row = await one('SELECT * FROM field_scope_invites WHERE id=?', [inv.invite_id]);
  assert.equal(row.token_hash, hashBidToken(inv.token));
  assert.ok(!JSON.stringify(row).includes(inv.token), 'the raw token is in no column');
  const all = await q('SELECT * FROM field_scope_invites');
  assert.ok(!JSON.stringify(all).includes(inv.token));
  const page = await createBrowser(app).get(`/share/bid/${inv.token}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Flat roof tear-off and TPO/);
  assert.equal(redactUrl(`/share/bid/${inv.token}/photo/3`), '/share/bid/[redacted]/photo/3');
  const listed = await sb.readPackage(t.scope, pkg, { money: true });
  assert.ok(!JSON.stringify(listed).includes(inv.token), 'the office view never carries a token');
});

test('unknown, malformed, revoked and regenerated tokens answer 404', async () => {
  const t = await tenant('gone@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id); const s1 = await sub(t, 'Alpha');
  const inv = await inviteOne(t, pkg, s1, NO_SEND); const anon = createBrowser(app);
  assert.equal((await anon.get(`/share/bid/${'f'.repeat(32)}`)).statusCode, 404);
  assert.equal((await anon.get('/share/bid/not-a-token')).statusCode, 404);
  assert.equal((await anon.get(`/share/bid/${inv.token}`)).statusCode, 200);
  const fresh = await sb.regenerateLink(t.scope, { invite_id: inv.invite_id }, NO_SEND);
  assert.notEqual(tokenOf(fresh.link), inv.token);
  assert.equal((await anon.get(`/share/bid/${inv.token}`)).statusCode, 404, 'the old link stops working');
  assert.equal((await anon.get(`/share/bid/${tokenOf(fresh.link)}`)).statusCode, 200);
  await sb.revokeInvite(t.scope, { invite_id: inv.invite_id });
  assert.equal((await anon.get(`/share/bid/${tokenOf(fresh.link)}`)).statusCode, 404, 'a revoked link is gone');
});

test('the public page shows its own package only: no address, customer, other package, other sub or other bid', async () => {
  const t = await tenant('public@subs.test'); const { job, photoId } = await jobWithPhoto(t);
  const pkgA = await pkgFor(t, job.id, { title: 'Package Alpha roofing', photo_ids: [photoId] });
  const pkgB = await pkgFor(t, job.id, { title: 'Package Beta gutters', trade: 'gutters', description: 'Seamless gutters on the north side', items: 'Hang 120 ft of gutter' });
  const sA = await sub(t, 'Alpha'); const sB = await sub(t, 'Bravo', { trades: 'roofing, gutters' });
  const a = await inviteOne(t, pkgA, sA, NO_SEND); const b = await inviteOne(t, pkgA, sB, NO_SEND); const c = await inviteOne(t, pkgB, sB, NO_SEND);
  await sb.submitBid(await sb.readInvite(b.token), bidForm(await items(t, pkgA), { base_bid: '4377.13' }));
  const anon = createBrowser(app);
  const html = (await anon.get(`/share/bid/${a.token}`)).body;
  assert.match(html, /Package Alpha roofing/); assert.match(html, /Richmond/);
  for (const leak of ['1427 Maple', 'Russ Smith', 'Package Beta', 'Seamless gutters', 'Bravo', 'bravo@subs.example', '4,377', '4377.13']) assert.ok(!html.includes(leak), `leaked: ${leak}`);
  const json = (await anon.get(`/share/bid/${a.token}?format=json`)).json();
  assert.equal(JSON.stringify(json).includes('Bravo'), false); assert.equal(JSON.stringify(json).includes('Beta'), false);
  // photos: package A lists the photo, package B does not
  assert.equal((await anon.get(`/share/bid/${a.token}/photo/${photoId}`)).statusCode, 200);
  assert.equal((await anon.get(`/share/bid/${c.token}/photo/${photoId}`)).statusCode, 404, 'a photo another package lists is not served on this token');
  assert.equal((await anon.get(`/share/bid/${a.token}/photo/999999`)).statusCode, 404);
  assert.equal((await anon.get(`/share/bid/${a.token}/doc/1`)).statusCode, 404);
  assert.equal(await sb.portalPhoto(await sb.readInvite(c.token), photoId), null);
});

test('a sub says it will bid, declines, and sends then replaces one bid with line items and alternates', async () => {
  const t = await tenant('bid@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id); const s1 = await sub(t, 'Alpha');
  const inv = await inviteOne(t, pkg, s1, NO_SEND); const its = await items(t, pkg); const alt = its.find((i) => i.kind === 'alternate'); const base = its.filter((i) => i.kind === 'base');
  const anon = createBrowser(app);
  assert.equal((await anon.post(`/share/bid/${inv.token}/respond`, { intent: 'will_bid' })).statusCode, 303);
  assert.equal((await one('SELECT status FROM field_scope_invites WHERE id=?', [inv.invite_id])).status, 'will_bid');
  const form = bidForm(its, { [`inc_${base[2].id}`]: '', [`alt_${alt.id}`]: '1', [`altp_${alt.id}`]: '1,500.00' });
  assert.equal((await anon.post(`/share/bid/${inv.token}/bid`, form)).statusCode, 303);
  let bid = await one('SELECT * FROM field_scope_bids WHERE invite_id=?', [inv.invite_id]);
  assert.equal(Number(bid.base_bid_cents), 950000); assert.equal(Number(bid.lead_time_days), 7); assert.equal(bid.status, 'submitted'); assert.equal(Number(bid.revision), 1);
  const lines = await q('SELECT item_id, included, price_cents FROM field_scope_bid_items WHERE bid_id=? ORDER BY item_id', [bid.id]);
  assert.equal(lines.length, its.length);
  assert.equal(Number(lines.find((l) => Number(l.item_id) === base[2].id).included), 0, 'the unticked line is stored as left out');
  assert.equal(Number(lines.find((l) => Number(l.item_id) === alt.id).price_cents), 150000);
  assert.equal((await one('SELECT status FROM field_scope_invites WHERE id=?', [inv.invite_id])).status, 'bid_in');
  // a resubmit replaces, it does not add
  await anon.post(`/share/bid/${inv.token}/bid`, bidForm(its, { base_bid: '9000', [`altp_${alt.id}`]: '-300', [`alt_${alt.id}`]: '1' }));
  assert.equal((await q('SELECT id FROM field_scope_bids WHERE invite_id=?', [inv.invite_id])).length, 1);
  bid = await one('SELECT * FROM field_scope_bids WHERE invite_id=?', [inv.invite_id]);
  assert.equal(Number(bid.base_bid_cents), 900000); assert.equal(Number(bid.revision), 2);
  assert.equal((await one('SELECT price_cents FROM field_scope_bid_items WHERE bid_id=? AND item_id=?', [bid.id, alt.id])).price_cents, -30000);
  assert.equal((await q('SELECT id FROM field_scope_bid_items WHERE bid_id=?', [bid.id])).length, its.length);
  // bad input is refused, nothing changes
  for (const bad of [{ base_bid: '' }, { base_bid: 'twelve' }, { base_bid: '-5' }, { base_bid: '0' }, { lead_time_days: '9999' }, { lead_time_days: '2.5' }, { [`alt_${alt.id}`]: '1', [`altp_${alt.id}`]: 'lots' }]) {
    const r = await anon.post(`/share/bid/${inv.token}/bid`, bidForm(its, bad));
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(Number((await one('SELECT base_bid_cents FROM field_scope_bids WHERE invite_id=?', [inv.invite_id])).base_bid_cents), 900000);
  // once a bid is in, declining is refused
  assert.equal((await anon.post(`/share/bid/${inv.token}/respond`, { intent: 'declined' })).statusCode, 409);
});

test('declining records the reason; a closed or past-due package takes no bids', async () => {
  const t = await tenant('close@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id); const late = await pkgFor(t, job.id, { title: 'Late one', due_at: '2020-01-01T09:00' });
  const s1 = await sub(t, 'Alpha'); const s2 = await sub(t, 'Bravo');
  const a = await inviteOne(t, pkg, s1, NO_SEND); const b = await inviteOne(t, pkg, s2, NO_SEND); const l = await inviteOne(t, late, s1, NO_SEND); const anon = createBrowser(app);
  await anon.post(`/share/bid/${a.token}/respond`, { intent: 'declined', reason: 'Booked through November' });
  const row = await one('SELECT status, decline_reason FROM field_scope_invites WHERE id=?', [a.invite_id]);
  assert.deepEqual([row.status, row.decline_reason], ['declined', 'Booked through November']);
  assert.equal((await anon.post(`/share/bid/${l.token}/bid`, bidForm(await items(t, late)))).statusCode, 409, 'past the due date');
  assert.equal((await anon.post(`/share/bid/${l.token}/respond`, { intent: 'will_bid' })).statusCode, 409);
  await sb.setPackageStatus(t.scope, { package_id: pkg, status: 'closed' });
  assert.equal((await anon.post(`/share/bid/${b.token}/bid`, bidForm(await items(t, pkg)))).statusCode, 409, 'closed');
  assert.match((await anon.get(`/share/bid/${b.token}`)).body, /closed/i);
  assert.equal((await q('SELECT id FROM field_scope_bids WHERE package_id IN (?,?)', [pkg, late])).length, 0);
  await sb.setPackageStatus(t.scope, { package_id: pkg, status: 'open' });
  assert.equal((await anon.post(`/share/bid/${b.token}/bid`, bidForm(await items(t, pkg)))).statusCode, 303, 'reopened');
});

test('leveling reads real bids: gaps flagged, uncleared subs never the lowest, prices need money.view', async () => {
  const t = await tenant('level@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id);
  const good = await sub(t, 'Alpha', { vendor_id: await vendor(t, { name: 'Alpha Roofing' }) });
  const short = await sub(t, 'Bravo', { vendor_id: await vendor(t, { name: 'Bravo Roofing' }) });
  const uninsured = await sub(t, 'Charlie', { vendor_id: await vendor(t, { name: 'Charlie Roofing', coi: '2020-01-01' }) });
  const its = await items(t, pkg); const base = its.filter((i) => i.kind === 'base');
  const bids = [[good, '10000', {}], [short, '8000', { [`inc_${base[1].id}`]: '' }], [uninsured, '7000', {}]];
  for (const [s, amount, over] of bids) { const inv = await inviteOne(t, pkg, s, NO_SEND); await sb.submitBid(await sb.readInvite(inv.token), bidForm(its, { base_bid: amount, ...over })); }
  const view = await sb.readPackage(t.scope, pkg, { money: true }); const L = view.leveling;
  const row = (name) => L.rows.find((r) => r.sub.startsWith(name));
  assert.equal(L.rows.length, 3);
  assert.equal(row('Alpha').is_lowest, true, 'the only cleared bid with the whole scope');
  assert.equal(L.lowest_bid_id, row('Alpha').bid_id); assert.equal(L.lowest_has_gaps, false);
  assert.deepEqual(row('Bravo').gaps, [base[1].id]); assert.equal(row('Bravo').base_bid_cents, 800000, 'the short bid is not repriced');
  assert.equal(row('Charlie').compliant, false); assert.equal(row('Charlie').is_lowest, false);
  assert.equal(L.lowest_overall_bid_id, row('Charlie').bid_id);
  assert.ok(row('Charlie').compliance.flags.some((f) => f.key === 'coi_expired'));
  const blind = await sb.readPackage(t.scope, pkg, { money: false });
  assert.deepEqual([blind.bids, blind.leveling], [[], null], 'without money.view no price leaves the server');
  assert.ok(!JSON.stringify(blind).includes('800000') && !JSON.stringify(blind).includes('8000'));
});

test('award makes a price-free work order, crews the sub and marks the other bids not awarded', async () => {
  const t = await tenant('award@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id);
  const s1 = await sub(t, 'Alpha', { phone: '555-0101', vendor_id: await vendor(t, { name: 'Alpha Roofing' }) });
  const s2 = await sub(t, 'Bravo', { vendor_id: await vendor(t, { name: 'Bravo Roofing' }) }); const s3 = await sub(t, 'Delta', { vendor_id: await vendor(t, { name: 'Delta Roofing' }) });
  const its = await items(t, pkg); const out = {};
  for (const [s, amount] of [[s1, '9876.54'], [s2, '11000'], [s3, '12000']]) { const inv = await inviteOne(t, pkg, s, NO_SEND); out[s] = inv; await sb.submitBid(await sb.readInvite(inv.token), bidForm(its, { base_bid: amount })); }
  await sb.respond(await sb.readInvite((await inviteOne(t, pkg, await sub(t, 'Echo'), NO_SEND)).token), { intent: 'declined', reason: 'Too busy' });
  const bids = (await sb.readPackage(t.scope, pkg, { money: true })).bids; const win = bids.find((b) => b.sub.startsWith('Alpha'));
  const r = await sb.awardBid(t.scope, { package_id: pkg, bid_id: win.id });
  assert.ok(r.work_order_id); assert.equal(r.override, false);
  const w = await one('SELECT * FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=?', [r.work_order_id, t.scope.workspaceId, t.scope.projectId]);
  assert.equal(Number(w.job_id), job.id); assert.equal(w.status, 'draft'); assert.equal(Number(w.crew_id), r.crew_id);
  assert.match(w.title, /Flat roof tear-off and TPO/); assert.match(w.instructions, /Install new TPO membrane/); assert.match(w.instructions, /Work 8 to 4/);
  const blob = `${w.title}
${w.instructions}
${w.materials_note}
${w.status_note}`;
  for (const price of ['9876', '987654', '9,876', '$']) assert.ok(!blob.includes(price), `the work order must not carry the price (${price})`);
  for (const k of Object.keys(w).filter((k) => /price|cents|amount|total/i.test(k))) assert.ok(w[k] == null || Number(w[k]) === 0, `work order money column ${k} must stay empty`);
  const member = await one("SELECT * FROM field_crew_members WHERE crew_id=? AND workspace_id=? AND project_id=?", [r.crew_id, t.scope.workspaceId, t.scope.projectId]);
  assert.equal(member.kind, 'sub'); assert.equal(member.user_id, null); assert.equal(member.phone, '555-0101');
  const after = await sb.readPackage(t.scope, pkg, { money: true });
  assert.equal(after.status, 'awarded'); assert.equal(after.work_order_id, r.work_order_id); assert.equal(after.awarded_bid_id, win.id);
  assert.deepEqual(after.bids.map((b) => [b.sub.split(' ')[0], b.status]).sort(), [['Alpha', 'awarded'], ['Bravo', 'not_awarded'], ['Delta', 'not_awarded']]);
  const states = Object.fromEntries((await q('SELECT s.name, i.status FROM field_scope_invites i JOIN field_sub_directory s ON s.id=i.sub_id WHERE i.workspace_id=?', [t.scope.workspaceId])).map((x) => [x.name, x.status]));
  assert.deepEqual(states, { Alpha: 'awarded', Bravo: 'not_awarded', Delta: 'not_awarded', Echo: 'declined' });
  const log = (await q("SELECT said FROM field_log WHERE workspace_id=? AND project_id=? AND kind='sub_bid'", [t.scope.workspaceId, t.scope.projectId])).map((x) => x.said).join('\n');
  assert.match(log, /awarded to Alpha Roofing/); assert.ok(!/\$|9876|9,876/.test(log), 'the Job Log carries no price');
  await assert.rejects(sb.awardBid(t.scope, { package_id: pkg, bid_id: bids.find((b) => b.sub.startsWith('Bravo')).id }), /already awarded/);
  // the crew sees the work order, and it has no price to mask
  const mine = await wo.listWorkOrders(t.scope, { job_id: job.id });
  assert.equal(mine.rows.length, 1); assert.ok(!JSON.stringify(mine.rows).includes('9876'));
  // the awarded sub's own page says so, and shows no number but its own
  const page = (await createBrowser(app).get(`/share/bid/${out[s1].token}`)).body;
  assert.match(page, /awarded/i); assert.ok(!page.includes('11,000') && !page.includes('12,000'));
  assert.match((await createBrowser(app).get(`/share/bid/${out[s2].token}`)).body, /another bidder/);
  assert.equal((await createBrowser(app).post(`/share/bid/${out[s2].token}/bid`, bidForm(its))).statusCode, 409, 'no bids after the decision');
});

test('a sub whose insurance or W-9 is not cleared needs the override to be awarded', async () => {
  const t = await tenant('cleared@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id);
  const noW9 = await sub(t, 'Alpha', { vendor_id: await vendor(t, { name: 'Alpha Roofing', w9: false }) }); const unlinked = await sub(t, 'Bravo');
  const its = await items(t, pkg);
  for (const s of [noW9, unlinked]) { const inv = await inviteOne(t, pkg, s, NO_SEND); await sb.submitBid(await sb.readInvite(inv.token), bidForm(its)); }
  const bids = (await sb.readPackage(t.scope, pkg, { money: true })).bids;
  await assert.rejects(sb.awardBid(t.scope, { package_id: pkg, bid_id: bids[0].id }), /not cleared.*W-9 not on file/);
  await assert.rejects(sb.awardBid(t.scope, { package_id: pkg, bid_id: bids[1].id }), /not cleared.*No vendor record linked/);
  assert.equal((await one('SELECT status FROM field_scope_packages WHERE id=?', [pkg])).status, 'open');
  assert.equal((await q('SELECT id FROM field_work_orders WHERE workspace_id=?', [t.scope.workspaceId])).length, 0, 'a refused award leaves no work order');
  const r = await sb.awardBid(t.scope, { package_id: pkg, bid_id: bids[0].id, override_compliance: '1' });
  assert.equal(r.override, true);
  assert.match((await one("SELECT said FROM field_log WHERE kind='sub_bid' AND said LIKE '%awarded%'")).said, /override/);
});

test('invites email only through the Outbound email switch; off means blocked and unsent', async () => {
  const t = await tenant('gate@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id);
  const s1 = await sub(t, 'Alpha'); const s2 = await sub(t, 'Bravo'); const s3 = await sub(t, 'Charlie'); const noMail = await sub(t, 'Delta', { email: '' });
  const off = await sb.inviteSubs(t.scope, { package_id: pkg, sub_ids: [s1] }, NO_SEND);
  assert.equal(off.invites[0].email_status, 'blocked'); assert.match(off.invites[0].email_detail, /off/i);
  assert.ok(off.invites[0].link, 'the one-time link is returned for the office to send by hand');
  assert.equal((await one('SELECT email_status FROM field_scope_invites WHERE id=?', [off.invites[0].invite_id])).email_status, 'blocked');
  await q('INSERT INTO crm_workspace_settings (workspace_id, outbound_email) VALUES (?,1) ON DUPLICATE KEY UPDATE outbound_email=1', [t.scope.workspaceId]);
  const sent = [];
  const on = await sb.inviteSubs(t.scope, { package_id: pkg, sub_ids: [s2, noMail] }, { send: async (m) => { sent.push(m); return { sent: true }; } });
  assert.equal(sent.length, 1); assert.equal(sent[0].to, 'bravo@subs.example');
  assert.match(sent[0].text, /share\/bid\/[a-f0-9]{32}/); assert.match(sent[0].subject, /Invitation to bid/);
  assert.equal(on.invites.find((i) => i.sub === 'Bravo').email_status, 'sent');
  assert.equal(on.invites.find((i) => i.sub === 'Delta').email_status, 'blocked'); assert.match(on.invites.find((i) => i.sub === 'Delta').email_detail, /No email/);
  const failed = await sb.inviteSubs(t.scope, { package_id: pkg, sub_ids: [s3] }, { send: async () => ({ sent: false, reason: 'SMTP is not configured' }) });
  assert.equal(failed.invites[0].email_status, 'failed'); assert.match(failed.invites[0].email_detail, /SMTP/);
  // inviting the same sub again makes no second link and sends nothing
  const again = await sb.inviteSubs(t.scope, { package_id: pkg, sub_ids: [s2] }, NO_SEND);
  assert.equal(again.invites[0].already, true); assert.equal(again.invites[0].link, null);
  assert.equal((await q('SELECT id FROM field_scope_invites WHERE package_id=? AND sub_id=?', [pkg, s2])).length, 1);
});

test('suggestions honor trade and radius, keep subs with no map point, and mark who is invited', async () => {
  const t = await tenant('radius@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id);
  const near = await sub(t, 'Near', { lat: '38.0406', lng: '-84.5037' }); const far = await sub(t, 'Far', { lat: '38.2527', lng: '-85.7585' });
  await sub(t, 'Nowhere'); await sub(t, 'Gutters', { trades: 'gutters', lat: '37.75', lng: '-84.29' });
  const wide = await sb.suggestSubs(t.scope, pkg, { radius_mi: '200' });
  assert.deepEqual(wide.subs.map((s) => s.name), ['Near', 'Far', 'Nowhere']);
  assert.equal(wide.job_has_point, true); assert.ok(wide.subs[0].miles > 20 && wide.subs[0].miles < 26);
  const tight = await sb.suggestSubs(t.scope, pkg, { radius_mi: '30' });
  assert.deepEqual(tight.subs.map((s) => s.name), ['Near', 'Nowhere']);
  await sb.inviteSubs(t.scope, { package_id: pkg, sub_ids: [near] }, NO_SEND);
  assert.equal((await sb.suggestSubs(t.scope, pkg, { radius_mi: '30' })).subs[0].invited, true);
  await sb.saveSub(t.scope, { id: far, name: 'Far', trades: 'roofing', lat: '38.2527', lng: '-85.7585', radius_mi: '20' });
  assert.ok(!(await sb.suggestSubs(t.scope, pkg)).subs.some((s) => s.name === 'Far'), "a sub's own service radius applies when no radius is typed");
  await assert.rejects(sb.saveSub(t.scope, { name: 'Bad', lat: '38' }), /both latitude and longitude/);
  await assert.rejects(sb.saveSub(t.scope, { name: 'Bad', vendor_id: '99999' }), /Vendor not found/);
});

test('tenant isolation: another workspace cannot read, invite into, level or award this one', async () => {
  const a = await tenant('a@subs.test'); const b = await tenant('b@subs.test');
  const { job } = await jobWithPhoto(a); const pkg = await pkgFor(a, job.id); const sa = await sub(a, 'Alpha', { vendor_id: await vendor(a, { name: 'Alpha Roofing' }) });
  const inv = await inviteOne(a, pkg, sa, NO_SEND); await sb.submitBid(await sb.readInvite(inv.token), bidForm(await items(a, pkg)));
  const bid = (await sb.readPackage(a.scope, pkg, { money: true })).bids[0];
  const sbTenant = await sub(b, 'Bravo'); const jobB = (await jobWithPhoto(b)).job; const pkgB = await pkgFor(b, jobB.id);
  await assert.rejects(sb.readPackage(b.scope, pkg, { money: true }), /not found/i);
  assert.deepEqual(await sb.listPackages(b.scope, { job_id: job.id }), [], "B's list of A's job id is empty");
  await assert.rejects(sb.inviteSubs(b.scope, { package_id: pkg, sub_ids: [sbTenant] }, NO_SEND), /not found/i);
  await assert.rejects(sb.inviteSubs(a.scope, { package_id: pkg, sub_ids: [sbTenant] }, NO_SEND), /not found/i, 'A cannot invite B\'s sub');
  await assert.rejects(sb.inviteSubs(b.scope, { package_id: pkgB, sub_ids: [sa] }, NO_SEND), /not found/i, "B cannot invite A's sub");
  await assert.rejects(sb.awardBid(b.scope, { package_id: pkg, bid_id: bid.id }), /not found/i);
  await assert.rejects(sb.awardBid(b.scope, { package_id: pkgB, bid_id: bid.id }), /Bid not found/i, "B's package cannot award A's bid");
  await assert.rejects(sb.updatePackage(b.scope, { package_id: pkg, title: 'hijacked' }), /not found/i);
  await assert.rejects(sb.setPackageStatus(b.scope, { package_id: pkg, status: 'closed' }), /not found/i);
  await assert.rejects(sb.regenerateLink(b.scope, { invite_id: inv.invite_id }, NO_SEND), /not found/i);
  await assert.rejects(sb.revokeInvite(b.scope, { invite_id: inv.invite_id }), /not found/i);
  await assert.rejects(sb.archiveSub(b.scope, { id: sa }), /not found/i);
  assert.deepEqual((await sb.listSubs(b.scope)).map((s) => s.name), ['Bravo']);
  assert.equal((await one('SELECT title FROM field_scope_packages WHERE id=?', [pkg])).title, 'Flat roof tear-off and TPO');
  assert.equal((await one('SELECT status FROM field_scope_packages WHERE id=?', [pkg])).status, 'open');
  // A's bid link still belongs to A only: the public page shows A's package and nothing of B's
  const html = (await createBrowser(app).get(`/share/bid/${inv.token}`)).body;
  assert.match(html, /Flat roof tear-off/); assert.ok(!html.includes('Bravo'));
  // a vendor of tenant B cannot be linked to tenant A's sub
  const vB = await vendor(b, { name: 'B vendor' });
  await assert.rejects(sb.saveSub(a.scope, { name: 'Leak', vendor_id: String(vB) }), /Vendor not found/);
});

test('the office page and its actions work over HTTP; a package page needs a session', async () => {
  const t = await tenant('http@subs.test'); const { job } = await jobWithPhoto(t); const sId = await sub(t, 'Alpha');
  const made = await t.b.post(`/field/sub-bids?project=${t.pid}`, { action: 'create-package', job_id: String(job.id), title: 'Gutter swap', trade: 'roofing', items: 'Hang gutter\nALT: Add guards' });
  assert.ok([200, 302, 303].includes(made.statusCode), `create-package -> ${made.statusCode}`);
  const pkg = await one('SELECT id, status FROM field_scope_packages WHERE workspace_id=? AND title=?', [t.scope.workspaceId, 'Gutter swap']);
  assert.ok(pkg, 'the package was created'); assert.equal(pkg.status, 'draft');
  const page = await t.b.get(`/field/sub-bids?project=${t.pid}&pkg=${pkg.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Gutter swap/); assert.match(page.body, /Invite subs/);
  const invited = await t.b.post(`/field/sub-bids?project=${t.pid}`, { action: 'invite', package_id: String(pkg.id), sub_ids: String(sId) });
  assert.equal(invited.statusCode, 200);
  assert.match(invited.body, /share\/bid\/[a-f0-9]{32}/, 'the one-time link is shown on the response');
  assert.equal((await one('SELECT status FROM field_scope_packages WHERE id=?', [pkg.id])).status, 'open');
  const reload = await t.b.get(`/field/sub-bids?project=${t.pid}&pkg=${pkg.id}`);
  assert.doesNotMatch(reload.body, /share\/bid\/[a-f0-9]{32}/, 'the link is not shown again');
  assert.equal((await t.b.get(`/field/sub-bids?project=${t.pid}&tab=directory`)).statusCode, 200);
  assert.equal((await t.b.get(`/field/sub-bids?project=${t.pid}&job=${job.id}`)).statusCode, 200);
  assert.equal((await createBrowser(app).get(`/field/sub-bids?project=${t.pid}&pkg=${pkg.id}`)).statusCode, 302, 'logged out goes to the sign-in page');
  const tab = await t.b.get(`/field/job?project=${t.pid}&job=${job.id}`);
  assert.match(tab.body, /Sub bids/);
});

test('permanently deleting a job removes its packages, invites, bids and bid lines', async () => {
  const t = await tenant('purge@subs.test'); const { job } = await jobWithPhoto(t); const pkg = await pkgFor(t, job.id); const s1 = await sub(t, 'Alpha');
  const inv = await inviteOne(t, pkg, s1, NO_SEND); await sb.submitBid(await sb.readInvite(inv.token), bidForm(await items(t, pkg)));
  const org = await import('../src/field/jobs-org.js');
  await org.trashJob(t.scope, { job_id: job.id });
  await org.purgeJob({ ...t.scope, role: 'owner' }, { job_id: job.id });
  for (const tb of ['field_scope_packages', 'field_scope_items', 'field_scope_files', 'field_scope_invites', 'field_scope_bids', 'field_scope_bid_items']) {
    assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${tb} WHERE workspace_id=?`, [t.scope.workspaceId])).n), 0, tb);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_sub_directory WHERE workspace_id=?', [t.scope.workspaceId])).n), 1, 'the directory outlives the job');
  assert.equal((await createBrowser(app).get(`/share/bid/${inv.token}`)).statusCode, 404, 'the sub link dies with the job');
});

// A login with jobs.view + jobs.edit but no documents.view and no money.view.
async function limitedUser(t) {
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, 'lim@subs.test', 'x', 'Lim', 'member', NOW())", [t.scope.workspaceId]);
  const r = await q("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?, 'Limited', ?)", [t.scope.workspaceId, JSON.stringify(['jobs.view', 'jobs.edit'])]);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.scope.workspaceId, u.insertId, r.insertId]);
  return { ...t.scope, userId: u.insertId, role: 'member' };
}

test('attaching documents needs documents.view, enforced on create and update', async () => {
  const t = await tenant('docs@subs.test'); const { job } = await jobWithPhoto(t); const lim = await limitedUser(t);
  const d = Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,'spec.pdf','application/pdf',10,?,?,'team')", [t.scope.workspaceId, t.scope.projectId, job.id, 'c'.repeat(64), `fixture/${t.pid}/spec.pdf`])).insertId);
  const base = { job_id: job.id, title: 'Docs test', items: 'One line' };
  await assert.rejects(sb.createPackage(lim, { ...base, document_ids: [d] }), { statusCode: 403 });
  assert.equal((await q('SELECT id FROM field_scope_packages WHERE workspace_id=?', [t.scope.workspaceId])).length, 0, 'a refused attach leaves no package');
  const made = await sb.createPackage(lim, base);
  await assert.rejects(sb.updatePackage(lim, { package_id: made.id, document_ids: [d] }), { statusCode: 403 });
  assert.equal((await q('SELECT id FROM field_scope_files WHERE package_id=?', [made.id])).length, 0);
  await sb.createPackage(t.scope, { ...base, title: 'Owner docs', document_ids: [d] }); // the owner holds documents.view
  assert.equal((await q('SELECT id FROM field_scope_files WHERE kind=? AND ref_id=?', ['document', d])).length, 1);
});

test('a new bid link needs money.view because the page shows the bid price', async () => {
  const t = await tenant('regen@subs.test'); const { job } = await jobWithPhoto(t); const lim = await limitedUser(t); const pkg = await pkgFor(t, job.id); const s1 = await sub(t, 'Alpha');
  const inv = await inviteOne(t, pkg, s1, NO_SEND); await sb.submitBid(await sb.readInvite(inv.token), bidForm(await items(t, pkg)));
  await assert.rejects(sb.regenerateLink(lim, { invite_id: inv.invite_id }, NO_SEND), { statusCode: 403 });
  assert.equal((await createBrowser(app).get(`/share/bid/${inv.token}`)).statusCode, 200, 'the old link is untouched by the refusal');
  const ok2 = await sb.regenerateLink(t.scope, { invite_id: inv.invite_id }, NO_SEND);
  assert.match(ok2.link, /\/share\/bid\/[a-f0-9]{32}$/);
});
