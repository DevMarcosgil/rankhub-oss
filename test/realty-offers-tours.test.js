// test/realty-offers-tours.test.js — realty lane 248 against the real app and test database: offers with the net sheet,
// the money.view gate (no sheet, no amount, no $ for a role without it), tenant isolation, one accepted offer per property,
// the buyer tour schedule, and the share link (hashed token, public page and PDF, revocation, log redaction).
// Every name, address, email and figure is a fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp, redactUrl } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const pm = await import('../src/pm/properties.js');
const of = await import('../src/pm/offers.js');
const tr = await import('../src/pm/tours.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Listings', `l-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }, b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const house = (t, name = 'Sample Listing') => pm.createProperty(t.scope, { name, address_line1: '9 Sample Rd', city: 'Richmond', state: 'KY' });
const offer = (t, p, extra = {}) => of.addOffer(t.scope, { property_id: p.id, buyer_name: 'Bea Buyer', agent_name: 'Avery Agent', price: '300,000', earnest: '3,000', financing: 'conventional', down_payment: '60,000', concessions: '5,000', warranty: '600', inspection_days: '7', closing_on: '2026-12-01', ...extra });
const anon = () => createBrowser(app);

test('offers: the comparison carries a net sheet built only from the numbers entered for the listing', async () => {
  const t = await tenant('o1@example.com'); const p = await house(t);
  const a = await offer(t, p); await offer(t, p, { buyer_name: 'Cal Cash', price: '290,000', financing: 'cash', concessions: '0', warranty: '0' });
  let l = await of.listOffers(t.scope, { property_id: p.id });
  assert.equal(l.sheet.default_applied, true, 'a Kentucky listing starts with KRS 142.050 on');
  assert.equal(l.offers[0].net.lines.find((x) => x.key === 'transfer_tax').cents, 30000);
  assert.equal(l.offers[0].net.complete, false, 'commission, costs and payoff are still not assumed');
  assert.equal(l.offers[0].net.net_cents, 30000000 - 30000 - 500000 - 60000);
  await of.saveSheet(t.scope, { property_id: p.id, commission_pct: '6', closing_costs: '2,500', payoff: '150,000', transfer_tax_mode: 'krs_142_050' });
  l = await of.listOffers(t.scope, { property_id: p.id });
  const n = l.offers.find((o) => o.id === a.id).net;
  assert.equal(n.complete, true);
  assert.equal(n.net_cents, 30000000 - (1800000 + 30000 + 250000 + 15000000 + 500000 + 60000));
  assert.ok(l.best_net_id);
  await assert.rejects(of.addOffer(t.scope, { property_id: p.id, buyer_name: 'X', price: '' }), (e) => e.statusCode === 400);
});

test('KY transfer tax default: on for a Kentucky property, off for another state, and removable per listing', async () => {
  const t = await tenant('o5@example.com');
  const ky = await house(t); const oh = await pm.createProperty(t.scope, { name: 'Ohio House', address_line1: '1 Elm St', city: 'Dayton', state: 'OH' });
  await offer(t, ky); await offer(t, oh);
  const key = (l) => l.offers[0].net.lines.find((x) => x.key === 'transfer_tax');
  assert.equal(key(await of.listOffers(t.scope, { property_id: ky.id })).cents, 30000);
  assert.equal(key(await of.listOffers(t.scope, { property_id: oh.id })).cents, null);
  await of.saveSheet(t.scope, { property_id: ky.id, transfer_tax_mode: 'none' });
  const off = await of.listOffers(t.scope, { property_id: ky.id });
  assert.equal(key(off).cents, null, 'a saved sheet is used as saved');
  assert.equal(off.sheet.default_applied, undefined);
  const html = await t.b.get(`/pm/offers?project=${t.projectId}&property_id=${ky.id}`);
  assert.ok(html.body.includes('KRS 142.050'), 'the exemptions note stays on the page');
});

test('money.view gate: a role without it gets sheet null and no amount anywhere in the JSON or the page', async () => {
  const t = await tenant('o2@example.com'); const p = await house(t);
  await offer(t, p, { price: '312,345.67' });
  await of.saveSheet(t.scope, { property_id: p.id, commission_pct: '6.5', closing_costs: '2,500', payoff: '150,000', transfer_tax_mode: 'krs_142_050' });
  const m = await member(t, 'nomoney@example.com', ['properties.view', 'properties.edit']);
  const l = await of.listOffers(m.scope, { property_id: p.id }, { money: false });
  assert.equal(l.sheet, null);
  assert.equal(l.offers[0].price_cents, null);
  assert.equal(l.offers[0].net, null);
  assert.equal(await of.readSheet(m.scope, p.id), null, 'readSheet without the money flag reads nothing');
  const j = await m.b.get(`/pm/offers?project=${t.projectId}&property_id=${p.id}&format=json`);
  assert.equal(j.statusCode, 200);
  for (const bad of ['312345', '31234567', '312,345', '"commission_bps"', '150000', '$']) assert.ok(!j.body.includes(bad), `JSON leaked ${bad}`);
  const h = await m.b.get(`/pm/offers?project=${t.projectId}&property_id=${p.id}`);
  assert.equal(h.statusCode, 200);
  for (const bad of ['312,345', 'Estimated seller net sheet', 'Net sheet inputs', 'KRS 142.050']) assert.ok(!h.body.includes(bad), `page leaked ${bad}`);
  const w = await m.b.post(`/pm/offers?project=${t.projectId}`, { action: 'add', property_id: p.id, buyer_name: 'Zed', price: '100,000' });
  assert.equal(w.statusCode, 403, 'entering an amount needs money.view');
  const own = await t.b.get(`/pm/offers?project=${t.projectId}&property_id=${p.id}`);
  assert.ok(own.body.includes('312,345.67'), 'the owner sees the price');
});

test('offers: tenant isolation, one accepted offer per property, edits close once decided', async () => {
  const t = await tenant('o3@example.com'); const other = await tenant('o4@example.com');
  const p = await house(t); const a = await offer(t, p); const b = await offer(t, p, { buyer_name: 'Dee Buyer' });
  await assert.rejects(of.listOffers(other.scope, { property_id: p.id }), (e) => e.statusCode === 404);
  await assert.rejects(of.setOfferStatus(other.scope, { offer_id: a.id, status: 'accepted' }), (e) => e.statusCode === 404);
  await of.setOfferStatus(t.scope, { offer_id: a.id, status: 'accepted' });
  await assert.rejects(of.setOfferStatus(t.scope, { offer_id: b.id, status: 'accepted' }), (e) => e.statusCode === 409);
  await assert.rejects(of.updateOffer(t.scope, { offer_id: a.id, property_id: p.id, buyer_name: 'Bea', price: '1' }), (e) => e.statusCode === 409);
  await of.setOfferStatus(t.scope, { offer_id: a.id, status: 'withdrawn' });
  await of.setOfferStatus(t.scope, { offer_id: b.id, status: 'accepted' });
  assert.equal((await one('SELECT status FROM rf_offers WHERE id=?', [b.id])).status, 'accepted');
});

test('tours: schedule across noon, one stop per address, tenant isolation, a tour cannot run past midnight', async () => {
  const t = await tenant('t1@example.com'); const other = await tenant('t2@example.com');
  const c = await crm.createContactTx(t.scope, { name: 'Bea Buyer', email: 'bea.buyer@example.com', phone: '5555550100' });
  const p = await house(t, 'Maple House');
  const tour = await tr.createTour(t.scope, { contact_id: c.id, tour_on: '2026-11-07', start_time: '11:00', agent_name: 'Avery Agent' });
  await tr.addStop(t.scope, { tour_id: tour.id, property_id: p.id, showing_minutes: '30', drive_minutes: '10' });
  await tr.addStop(t.scope, { tour_id: tour.id, address: '12 Oak St, Lexington, KY', showing_minutes: '45', drive_minutes: '20', note: 'Park on the street' });
  const r = await tr.readTour(t.scope, tour.id);
  assert.deepEqual(r.schedule.rows.map((x) => [x.arrive, x.depart]), [['11:10 AM', '11:40 AM'], ['12:00 PM', '12:45 PM']]);
  assert.match(r.schedule.rows[0].address, /9 Sample Rd/);
  await assert.rejects(tr.readTour(other.scope, tour.id), (e) => e.statusCode === 404);
  await assert.rejects(tr.addStop(other.scope, { tour_id: tour.id, address: 'x' }), (e) => e.statusCode === 404);
  await tr.addStop(t.scope, { tour_id: tour.id, address: 'Far', showing_minutes: '240', drive_minutes: '240' }); // ends 8:45 PM
  await assert.rejects(tr.addStop(t.scope, { tour_id: tour.id, address: 'Farther', showing_minutes: '240', drive_minutes: '240' }), (e) => e.statusCode === 400);
  const stops = r.schedule.rows; // the first read, before the Far stop
  await tr.moveStop(t.scope, { stop_id: stops[1].id, dir: 'up' });
  assert.equal((await tr.readTour(t.scope, tour.id)).schedule.rows[0].address, '12 Oak St, Lexington, KY');
  const pdf = await t.b.get(`/pm/tours/${tour.id}.pdf?project=${t.projectId}`);
  assert.equal(pdf.statusCode, 200);
  assert.match(String(pdf.headers['content-type']), /application\/pdf/);
  assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
  assert.equal((await other.b.get(`/pm/tours/${tour.id}.pdf?project=${other.projectId}`)).statusCode, 404);
});

test('tour share link: only the hash is stored, public page and PDF work, a new link or a revoke turns the old one off, no contact data leaks', async () => {
  const t = await tenant('t3@example.com');
  const c = await crm.createContactTx(t.scope, { name: 'Bea Buyer', email: 'bea.buyer@example.com', phone: '5555550199' });
  const tour = await tr.createTour(t.scope, { contact_id: c.id, tour_on: '2026-11-07', start_time: '09:30', agent_name: 'Avery Agent' });
  await tr.addStop(t.scope, { tour_id: tour.id, address: '12 Oak St, Lexington, KY', showing_minutes: '30', drive_minutes: '0', note: 'Gate is open' });
  const l1 = await tr.createTourLink(t.scope, { tour_id: tour.id });
  assert.match(l1.token, /^[a-f0-9]{32}$/);
  const row = await one('SELECT token_hash FROM rf_tour_links WHERE tour_id=?', [tour.id]);
  assert.equal(row.token_hash, tr.hashToken(l1.token));
  assert.ok(!JSON.stringify(await q('SELECT * FROM rf_tour_links')).includes(l1.token), 'the token is not stored');
  assert.ok(!JSON.stringify(await q('SELECT * FROM crm_activity')).includes(l1.token), 'the token is not in the activity log');
  const page = await anon().get(l1.path);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('12 Oak St') && page.body.includes('9:30 AM'));
  for (const bad of ['bea.buyer@example.com', '5555550199']) assert.ok(!page.body.includes(bad), `public page leaked ${bad}`);
  const json = await anon().get(`${l1.path}?format=json`);
  assert.equal(json.statusCode, 200);
  assert.ok(!/link_id|workspace_id|project_id|contact_id/.test(json.body));
  const pdf = await anon().get(`${l1.path}/tour.pdf`);
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
  assert.equal((await one('SELECT views FROM rf_tour_links WHERE tour_id=?', [tour.id])).views, 1, 'a page view counts, the JSON and PDF reads do not');
  assert.equal((await anon().get('/share/tour/00000000000000000000000000000000')).statusCode, 404);
  assert.equal((await anon().get('/share/tour/not-a-token')).statusCode, 404);
  const l2 = await tr.createTourLink(t.scope, { tour_id: tour.id });
  assert.equal((await anon().get(l1.path)).statusCode, 404, 'a new link turns the old one off');
  assert.equal((await anon().get(l2.path)).statusCode, 200);
  await tr.revokeTourLink(t.scope, { tour_id: tour.id });
  assert.equal((await anon().get(l2.path)).statusCode, 404);
  const l3 = await tr.createTourLink(t.scope, { tour_id: tour.id });
  await tr.setTourStatus(t.scope, { tour_id: tour.id, status: 'canceled' });
  assert.equal((await anon().get(l3.path)).statusCode, 404, 'a canceled tour is not served');
  const r = redactUrl(`${l3.path}/tour.pdf?x=1`);
  assert.ok(!r.includes(l3.token) && r.startsWith('/share/tour/[redacted]'));
});
