// test/ghl-batch-r2.db.test.js - GHL Batch R2 (23 rows: W1.4, W1.7, W2.1, W2.4, W2.5, W3.1, W3.2, W3.3, W3.4 remainders)
// against MariaDB. Every R2 flag defaults off; tests turn flags on by writing config.crm directly, like the other flag
// suites. Vendor APIs are faked through each module's injectable http - nothing leaves the machine. SENDING OFF: no
// provider is configured in the test database and every send-shaped path is asserted as a draft or blocked outcome,
// never a sent or queued message. Invented data only.
// Run one file at a time on the VPS test database (TEST_DATABASE_URL from /root/rh-run.sh).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const tc = await import('../src/crm/thread-cards.js');
const hs = await import('../src/crm/hubspot-live.js');
const mo = await import('../src/crm/mailbox-oauth.js');
const rentals = await import('../src/crm/rentals.js');
const icsSync = await import('../src/crm/rental-ics-sync.js');
const leadSync = await import('../src/ads/lead-sync.js');
const depth = await import('../src/crm/depth.js');
const merge = await import('../src/crm/depth.js');
const pn = await import('../src/crm/panel-w14.js');
const conn = await import('../src/crm/calendar-connections.js');
const bp = await import('../src/crm/booking-pay.js');
const dnsP = await import('../src/crm/dns-providers.js');

const FLAGS = ['hubspotLive', 'mailboxOauth', 'threadCardActions', 'waButtonWait', 'rentalWhatsapp', 'rentalVariants', 'rentalIcsSync', 'rentalRateUnits', 'bookingPayLater', 'bookingCardFile', 'paypalEnabled', 'meetProviders', 'googleCalendar', 'calendlySync', 'bookingPageCode', 'visitCustomerTell', 'leadBooking', 'customValueLangs', 'i18nPageBodies', 'personalInbox', 'adsLeadSync', 'labelsEverywhere'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const f of FLAGS) config.crm[f] = false; });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: Number(p.insertId), userId, role: 'owner', customUrl: true };
  return { scope, contact: (name, email2, extra = {}) => tx((db) => createContact(db, scope, { name, email: email2, ...extra })) };
}
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// ---------- D-A1-159: HubSpot live pull through the import pipeline ----------
test('hubspot: connect validates the token, pull imports contacts through the pipeline', async () => {
  const t = await tenant('hs@example.com');
  await assert.rejects(() => hs.connectHubspot(t.scope, { api_token: 'pat-na1-' + 'x'.repeat(30) }), /off on this server/);
  on('hubspotLive');
  const calls = [];
  const http = async (url) => {
    calls.push(String(url));
    if (/[?&]limit=1(&|$)/.test(String(url))) return jsonRes({ results: [] });
    if (String(url).includes('/objects/contacts')) return jsonRes({ results: [{ id: '51', properties: { firstname: 'Ada', lastname: 'Lovelace', email: 'ada@analyticalengines.com', phone: '8595550100', company: 'Analytical Engines' } }] });
    if (String(url).includes('/objects/deals')) return jsonRes({ results: [] });
    return jsonRes({}, 404);
  };
  hs.setHubspotHttp(http);
  const c = await hs.connectHubspot(t.scope, { api_token: 'pat-na1-' + 'x'.repeat(30), portal_label: 'Main portal' });
  assert.equal(c.connected, true);
  const row = await one('SELECT secret, portal_label FROM crm_hubspot_connections WHERE workspace_id=? AND project_id=?', [t.scope.workspaceId, t.scope.projectId]);
  assert.ok(!String(row.secret).includes('pat-na1'), 'the token is sealed, never stored in plain text');
  const run = await hs.pullHubspot(t.scope);
  assert.equal(run.contacts_pulled, 1);
  const contact = await one("SELECT name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email='ada@analyticalengines.com'", [t.scope.workspaceId, t.scope.projectId]);
  assert.ok(contact, 'the pulled contact landed through the import pipeline');
  const st = await hs.hubspotStatus(t.scope);
  assert.equal(st.last_run.contacts_pulled, 1);
  hs.setHubspotHttp(null);
});

// ---------- D-A2-020: mailbox OAuth ----------
test('mailbox oauth: the callback saves an oauth mailbox; xoauth2 carries the bearer token', async () => {
  const t = await tenant('mo@example.com');
  on('mailboxOauth', 'personalInbox');
  process.env.GOOGLE_MAILBOX_CLIENT_ID = 'id-123'; process.env.GOOGLE_MAILBOX_CLIENT_SECRET = 'secret-123';
  const http = async (url, opts = {}) => {
    if (String(url).includes('oauth2.googleapis.com/token')) return jsonRes({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
    if (String(url).includes('userinfo')) return jsonRes({ email: 'person@example.com' });
    return jsonRes({}, 404);
  };
  const r = await mo.completeMailboxLogin(t.scope, 'google', 'code-1', { http });
  assert.equal(r.address, 'person@example.com');
  const box = await one('SELECT * FROM crm_user_mailboxes WHERE workspace_id=? AND user_id=?', [t.scope.workspaceId, t.scope.userId]);
  assert.equal(box.auth_type, 'oauth');
  assert.equal(box.host, 'imap.gmail.com');
  assert.ok(!String(box.secret).includes('at-1'), 'tokens are sealed');
  const xo = await mo.xoauth2For(box, { http });
  assert.ok(xo.startsWith('user=person@example.com\x01auth=Bearer at-1'));
  delete process.env.GOOGLE_MAILBOX_CLIENT_ID; delete process.env.GOOGLE_MAILBOX_CLIENT_SECRET;
});

// ---------- GHL-044: thread card actions ----------
test('thread cards: actions appear only with the flag; mark-paid settles; send-again drafts while email is off', async () => {
  const t = await tenant('tc@example.com');
  const c = await t.contact('Card Contact', 'card@example.com');
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Job', due_date: '2026-12-31' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Work', quantity: '1', unit_price: '100.00', taxable: '0' });
  await pay.finalize(t.scope, { document_id: inv.id });
  let cards = await tc.threadCards(t.scope, { id: c.id }, { canMoney: true, actions: false });
  assert.ok(!cards.find((x) => x.type === 'invoice')?.actions, 'no actions while the flag is off');
  cards = await tc.threadCards(t.scope, { id: c.id }, { canMoney: true, actions: true });
  const acts = cards.find((x) => x.type === 'invoice')?.actions || [];
  assert.deepEqual(acts.map((a) => a.action), ['card-invoice-paid', 'card-invoice-send']);
  await assert.rejects(() => tc.cardAction(t.scope, { card_action: 'card-invoice-paid', card_id: inv.id }), /off on this server/);
  on('threadCardActions');
  const sent = await tc.cardAction(t.scope, { card_action: 'card-invoice-send', card_id: inv.id });
  assert.notEqual(sent.status, 'queued', 'SENDING OFF: the re-send is a blocked draft while outbound email is off');
  const msg = await one('SELECT status FROM crm_messages WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [t.scope.workspaceId, t.scope.projectId]);
  assert.equal(msg.status, 'blocked');
  const paid = await tc.cardAction(t.scope, { card_action: 'card-invoice-paid', card_id: inv.id });
  assert.equal(paid.status, 'paid');
  const doc = await pay.readDocument(t.scope, inv.id);
  assert.equal(doc.status, 'paid');
});

// ---------- rentals: variants, rate units, hourly booking, ICS sync ----------
test('rentals: flag-off saves ignore the new fields; flag-on saves and books them', async () => {
  const t = await tenant('rent@example.com');
  const DAY = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10); // future check-in day; a fixed date goes stale and trips the past-check-in guard
  const offSave = await rentals.saveListing(t.scope, { name: 'Cabin', nightly: '100.00', max_guests: 4, rate_unit: 'week', variants: [{ name: 'King', units: 1, delta: '20.00' }], ics_url: 'https://cal.example/x.ics' });
  let row = await one('SELECT rate_unit, variants, ics_url FROM crm_rental_listings WHERE id=?', [offSave.id]);
  assert.ok(!row.rate_unit || row.rate_unit === 'night', 'rate unit untouched while its flag is off');
  assert.ok(!row.variants, 'variants untouched while their flag is off');
  on('rentalVariants', 'rentalRateUnits', 'rentalIcsSync');
  const id = (await rentals.saveListing(t.scope, { name: 'Hourly studio', nightly: '50.00', max_guests: 2, rate_unit: 'hour', variants: [{ name: 'King', units: 1, delta: '10.00' }], ics_url: 'https://cal.example/x.ics' })).id;
  row = await one('SELECT rate_unit, variants, ics_url FROM crm_rental_listings WHERE id=?', [id]);
  assert.equal(row.rate_unit, 'hour');
  assert.equal((typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants)[0].name, 'King');
  const listing = await rentals.publicListing((await one('SELECT token FROM crm_rental_listings WHERE id=?', [id])).token);
  const quote = await rentals.quoteFor(listing, { start: DAY, start_time: '22:00', end_time: '01:00', guests: 1, variant_id: 'v1' });
  assert.equal(quote.hours, 3);
  assert.equal(quote.total_cents, 3 * 6000);
  const booked = await rentals.bookStayPublic(listing, { name: 'Guest One', email: 'guest@example.com', start: DAY, request_key: randomUUID(), start_time: '22:00', end_time: '01:00', guests: 1, variant_id: 'v1' });
  assert.ok(booked.id || booked.booking_id || booked.receipt, 'the hourly stay booked');
  const brow = await one('SELECT variant_id, start_time, end_time FROM crm_rental_bookings WHERE listing_id=? ORDER BY id DESC LIMIT 1', [id]);
  assert.equal(brow.variant_id, 'v1');
  assert.equal(brow.start_time, '22:00');
  await assert.rejects(() => rentals.bookStayPublic(listing, { name: 'Guest Two', email: 'two@example.com', start: DAY, request_key: randomUUID(), start_time: '23:00', end_time: '02:00', guests: 1, variant_id: 'v1' }), /already|taken|available/i);
});
test('ics sync: a fetched calendar becomes blocked nights and stamps the listing', async () => {
  const t = await tenant('ics@example.com');
  on('rentalIcsSync');
  const id = (await rentals.saveListing(t.scope, { name: 'Synced cabin', nightly: '80.00', max_guests: 4, ics_url: 'https://cal.example/x.ics' })).id;
  icsSync.setIcsFetch(async () => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ext-1\r\nDTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261222\r\nSUMMARY:Booked elsewhere\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
  const r = await icsSync.syncListingIcs(t.scope.workspaceId, id);
  assert.ok(r && r.added >= 1, JSON.stringify(r));
  const after1 = await one('SELECT ics_last_sync_at, ics_last_error FROM crm_rental_listings WHERE id=?', [id]);
  assert.ok(after1.ics_last_sync_at, 'the sync stamp is set');
  assert.equal(after1.ics_last_error, '');
  icsSync.setIcsFetch(null);
});

// ---------- D-A2-105: lead booking link is a draft, never sent ----------
test('lead booking: the booking link lands as a draft message (sending off)', async () => {
  const t = await tenant('lead@example.com');
  on('adsLeadSync', 'leadBooking');
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, booking_secret, name, timezone, availability, active) VALUES (?,?,?,'secret','Visits','America/New_York','{}',1)", [t.scope.workspaceId, t.scope.projectId, 'tok' + Math.random().toString(16).slice(2, 18)]);
  const c = await t.contact('Lead One', 'lead@example.com', { phone: '8595550111' });
  await leadSync.saveFormMap(t.scope, { form_id: 'form-1', booking_calendar_id: Number(cal.insertId) });
  const r = await leadSync.draftBookingLink(t.scope, c.id, 'form-1');
  assert.ok(r?.link.includes('/b/'));
  const msg = await one('SELECT status FROM crm_messages WHERE id=?', [r.draft_id]);
  assert.ok(['draft', 'blocked'].includes(msg.status), `the message is a draft, got ${msg.status}`);
  config.crm.leadBooking = false;
  assert.equal(await leadSync.draftBookingLink(t.scope, c.id, 'form-1'), null, 'flag off: no draft is made');
});

// ---------- D-A1-101 custom value texts + D-A1-036 labels in merge output ----------
test('merge: custom value texts and labels follow the flags', async () => {
  const t = await tenant('merge@example.com');
  const c = await t.contact('Merge Person', 'mergep@example.com');
  await depth.saveCustomValue(t.scope, { label: 'Office phone', value_key: 'office_phone', value_text: 'Call 859-555-0100' });
  await depth.saveCustomValueText(t.scope, { value_key: 'office_phone', lang: 'es', value_text: 'Llame al 859-555-0100' });
  await q("UPDATE workspaces SET outbound_language='es' WHERE id=?", [t.scope.workspaceId]);
  assert.equal(await merge.renderMergeFields(t.scope, '{{custom.office_phone}}', c.id), 'Call 859-555-0100', 'flag off: the base value');
  on('customValueLangs');
  assert.equal(await merge.renderMergeFields(t.scope, '{{custom.office_phone}}', c.id), 'Llame al 859-555-0100', 'flag on: the outbound-language text');
  assert.equal(await merge.renderMergeFields(t.scope, '{{labels.contacts}}', c.id), '', 'labels token blank while its flag is off');
  on('labelsEverywhere');
  await pn.saveLabels(t.scope, { contacts_plural: 'Clients' });
  assert.equal(await merge.renderMergeFields(t.scope, '{{labels.contacts}}', c.id), 'Clients');
});

// ---------- D-A2-037 / GHL-059: calendar connections ----------
test('calendly: a token connects after whoami; google without a field account is a clear 409', async () => {
  const t = await tenant('cal@example.com');
  await assert.rejects(() => conn.connectCalendly(t.scope, { token: 'x'.repeat(30) }), /off|not set|turned off/i);
  on('calendlySync', 'googleCalendar');
  conn.setAdapterFactory(async () => ({ whoami: async () => 'Person', busy: async () => [], createEvent: async () => { throw new Error('not_supported'); }, updateEvent: async () => { throw new Error('not_supported'); }, deleteEvent: async () => { throw new Error('not_supported'); } }));
  const r = await conn.connectCalendly(t.scope, { token: 'x'.repeat(30) });
  assert.ok(r.id, 'the calendly connection saved');
  conn.setAdapterFactory(null);
  await assert.rejects(() => conn.connectGoogle(t.scope), /Google|connect/i);
});

// ---------- D-A2-025/026: booking pay rules ----------
test('booking pay rules: pay-later and card fields save only with their flags; a no-show with no card cannot charge', async () => {
  const t = await tenant('pay2@example.com');
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, booking_secret, name, timezone, availability, active) VALUES (?,?,?,'secret','Visits','America/New_York','{}',1)", [t.scope.workspaceId, t.scope.projectId, 'tok' + Math.random().toString(16).slice(2, 18)]);
  const calId = Number(cal.insertId);
  await bp.saveRule(t.scope, { calendar_id: calId, mode: 'full', price_seat: '100.00', pay_later: '1', keep_card: '1', no_show_fee: '25.00' });
  let rule = await bp.getRule(t.scope, calId);
  assert.equal(Number(rule.pay_later || 0), 0, 'flag off: pay_later is not stored');
  on('bookingPayLater', 'bookingCardFile');
  await bp.saveRule(t.scope, { calendar_id: calId, mode: 'full', price_seat: '100.00', pay_later: '1', keep_card: '1', no_show_fee: '25.00' });
  rule = await bp.getRule(t.scope, calId);
  assert.equal(Number(rule.pay_later), 1);
  assert.equal(Number(rule.keep_card), 1);
  assert.equal(Number(rule.no_show_fee_cents), 2500);
  await assert.rejects(() => bp.chargeNoShow(t.scope, { appointment_id: 999999 }, { isAdmin: true }), /not found|no card|Appointment/i);
});

// ---------- GHL-132: the Hostinger adapter pushes through the shared engine ----------
test('dns push: hostinger adapter creates a missing record and leaves an existing one', async () => {
  const calls = [];
  dnsP.setHttp(async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET' });
    // Hostinger's real zone answer: a bare array of record sets with relative names and grouped contents.
    if ((opts.method || 'GET') === 'GET') return jsonRes([{ type: 'TXT', name: 'proof', ttl: 3600, records: [{ content: 'already', is_disabled: false }] }]);
    return jsonRes({ message: 'Request accepted' });
  });
  const adapter = dnsP.hostingerAdapter('tok-123');
  const out = await dnsP.pushRecords(adapter, 'example.com', [
    { key: 'proof', label: 'Proof', type: 'TXT', name: 'proof.example.com', value: 'already' },
    { key: 'proof2', label: 'Proof 2', type: 'TXT', name: 'proof2.example.com', value: 'new-value' },
  ]);
  assert.equal(out.find((r) => r.name === 'proof.example.com')?.state, 'exists');
  assert.equal(out.find((r) => r.name === 'proof2.example.com')?.state, 'created');
  const put = calls.find((c) => c.method === 'PUT');
  assert.ok(put, 'the missing record is created through a zone update (PUT)');
  assert.ok(calls.some((c) => c.url.startsWith('https://developers.hostinger.com')), 'the Hostinger API base is used');
  dnsP.setHttp(null);
});
