// test/concierge.referrals.db.test.js — Concierge TrnKey parity (2026-12-14): the referral store layer
// (src/concierge/referrals.js) against a real database: create/list/read scoping, journey advance with the
// terminal lock, partner-token rotate/revoke, and the fail-closed partner lookup by token. Run it alone with
// your own TEST_DATABASE_URL (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { one, closePool } = await import('../src/db.js');
const referrals = await import('../src/concierge/referrals.js');
const { createBrowser } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { signSession } = await import('../src/auth.js');
const { world } = await import('./concierge.fixtures.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const scope = { workspaceId: 7, projectId: 21, userId: 3 };
const input = {
  client_role: 'seller', client_name: 'Jamie Client', client_email: 'jamie@example.com',
  property_city: 'Lexington', property_state: 'KY', closing_date: '2026-12-20',
  referrer_name: 'Rita Realtor', referrer_email: 'rita@kw.com', referrer_company: 'Keller Williams Commonwealth',
  snapshot_notes: 'Gate code is 4411. Roof is 12 years old.',
};

test('create stores a scrubbed, scoped referral and returns the raw partner token once', async () => {
  const made = await referrals.createReferral(scope, input);
  assert.equal(made.referral.journey_status, 'submitted');
  assert.equal(made.referral.referrer_company, 'Keller Williams Commonwealth');
  assert.ok(!made.referral.snapshot_notes.includes('4411'));
  assert.equal(made.referral.partner_token_hint, made.partner_raw_token.slice(-6));
  const stored = await one('SELECT partner_token_hash, partner_token_hint FROM concierge_referrals WHERE id = ?', [made.referral.id]);
  assert.equal(stored.partner_token_hint.length, 6);
  assert.notEqual(stored.partner_token_hash, made.partner_raw_token);
  // Scoped reads: another workspace/project sees nothing.
  await assert.rejects(() => referrals.readReferral({ workspaceId: 8, projectId: 21 }, made.referral.id), /Referral not found/);
  await assert.rejects(() => referrals.readReferral({ workspaceId: 7, projectId: 22 }, made.referral.id), /Referral not found/);
  assert.equal((await referrals.listReferrals(scope)).length, 1);
  assert.equal((await referrals.listReferrals({ workspaceId: 8, projectId: 21 })).length, 0);
});

test('partner lookup by token: good token reads the journey, bad/expired/revoked read nothing', async () => {
  const made = await referrals.createReferral(scope, input);
  const view = await referrals.partnerViewByToken(made.partner_raw_token);
  assert.equal(view.client_name, 'Jamie Client');
  assert.equal(view.partner_credit, 'Keller Williams Commonwealth');
  assert.equal(view.closing_date, '2026-12-20');
  assert.equal(await referrals.partnerViewByToken('rhconc_nope'), null);
  assert.equal(await referrals.partnerViewByToken(''), null);
  await referrals.revokePartnerToken(scope, made.referral.id);
  assert.equal(await referrals.partnerViewByToken(made.partner_raw_token), null);
  const rotated = await referrals.rotatePartnerToken(scope, made.referral.id);
  assert.equal(await referrals.partnerViewByToken(made.partner_raw_token), null, 'the old token dies at rotate');
  assert.ok(await referrals.partnerViewByToken(rotated.partner_raw_token), 'the new token works');
});

test('journey advance moves forward and locks at a terminal status', async () => {
  const made = await referrals.createReferral(scope, input);
  assert.equal((await referrals.advanceReferralStatus(scope, made.referral.id, 'assigned')).journey_status, 'assigned');
  assert.equal((await referrals.advanceReferralStatus(scope, made.referral.id, 'completed')).journey_status, 'completed');
  await assert.rejects(() => referrals.advanceReferralStatus(scope, made.referral.id, 'assigned'), /terminal_status/);
});

test('Classic referrals keeps the selected business when creating, filtering and opening a referral', async () => {
  const w = await world();
  const cookie = 'rh_session=' + signSession({ uid: w.userId, wid: w.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const b = createBrowser(app, { cookie });
  const page = `/concierge/referrals?project=${w.repair}`;
  const empty = load((await b.get(page)).body);
  assert.equal(empty('a.btn[href*="/concierge/referral-new"]').attr('href'), `/concierge/referral-new?project=${w.repair}`);
  const chosen = await referrals.createReferral(w.provider, input);
  await referrals.advanceReferralStatus(w.provider, chosen.referral.id, 'assigned');
  await referrals.createReferral(w.provider, { ...input, client_name: 'Another status' });
  await referrals.createReferral(w.referrer, { ...input, client_name: 'Other business' });
  const filtered = await b.get(page + '&status=assigned');
  assert.equal(filtered.statusCode, 200);
  const $ = load(filtered.body);
  const form = $('form[action="/concierge/referrals"]');
  assert.equal(form.find('[name="project"]').val(), String(w.repair));
  assert.equal(form.find('[name="status"]').val(), 'assigned');
  assert.equal($('a').filter((i, a) => $(a).text().trim() === input.client_name).attr('href'),
    `/concierge/referral?project=${w.repair}&id=${chosen.referral.id}`);
  assert.doesNotMatch(filtered.body, /Another status|Other business|rhconc_[a-f0-9]{48}/);
});

test('over HTTP: Classic create shows the token once, advance moves the partner page, public intake lands', async () => {
  const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
  const form = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
  const w = await world();
  const b = createBrowser(app, { cookie: `rh_session=${session(w.userId, w.workspaceId)}` });
  let r = await b.post(`/concierge/referral-new?project=${w.repair}`, form({
    action: 'create', client_name: 'Jamie Client', client_role: 'seller', client_email: 'jamie@example.com',
    property_city: 'Lexington', referrer_name: 'Rita Realtor', referrer_company: 'KW Commonwealth',
    snapshot_notes: 'Gate code is 4411. Roof is 12 years old.', closing_date: '2026-12-20',
  }));
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const token = /rhconc_[a-f0-9]{48}/.exec(r.body)?.[0];
  assert.ok(token, 'raw partner token shown once on create');
  const id = /\/concierge\/referral\?project=\d+&id=(\d+)/.exec(r.body)?.[1];
  assert.ok(id, 'link to detail');
  r = await b.get(`/concierge/referral?project=${w.repair}&id=${id}`);
  assert.equal(r.statusCode, 200); assert.match(r.body, /KW Commonwealth/);
  assert.ok(!r.body.includes('4411'), 'snapshot scrubbed in the stored record');
  r = await b.post(`/concierge/referral?project=${w.repair}`, form({ action: 'advance', id, journey_status: 'assigned' }));
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  const anon = createBrowser(app, {});
  r = await anon.get(`/share/referral/${token}`);
  assert.equal(r.statusCode, 200); assert.match(r.body, /Assigned/); assert.match(r.body, /KW Commonwealth/);
  assert.ok(!r.body.includes('jamie@example.com'), 'partner page hides contact details');
  r = await anon.get('/share/referral/rhconc_deadbeef');
  assert.equal(r.statusCode, 404, 'bad partner token fails closed');
  r = await anon.get('/concierge');
  assert.equal(r.statusCode, 200); assert.match(r.body, /Buyer/); assert.match(r.body, /Investor/);
  r = await anon.post('/concierge/intake', form({ ws: w.workspaceId, project: w.repair, client_name: 'Walk In', client_role: 'renter', referrer_name: 'Sam', website: '' }));
  assert.equal(r.statusCode, 200, r.body.slice(0, 300)); assert.match(r.body, /Thank you/);
  r = await anon.post('/concierge/intake', form({ ws: w.workspaceId, project: w.repair, client_name: 'Bot', website: 'http://spam.example' }));
  assert.equal(r.statusCode, 200, 'honeypot answers like a success');
  r = await b.get(`/concierge/referrals?project=${w.repair}`);
  assert.match(r.body, /Walk In/);
  assert.ok(!r.body.includes('Bot'), 'honeypot stored nothing');
});

test('public intake creates a public-sourced referral in the target workspace only', async () => {
  const made = await referrals.createPublicReferral({ workspaceId: 9, projectId: 31 }, { client_name: 'Walk In', client_role: 'renter', referrer_name: 'Sam' });
  assert.equal(made.referral.source_kind, 'public');
  assert.equal(made.referral.referrer_name, 'Sam');
  assert.equal((await referrals.listReferrals({ workspaceId: 9, projectId: 31 })).length, 1);
  await assert.rejects(() => referrals.createPublicReferral({ workspaceId: 9, projectId: 31 }, { client_role: 'buyer' }), /Your name is required/);
});
