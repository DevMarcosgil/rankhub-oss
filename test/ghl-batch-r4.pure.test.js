// test/ghl-batch-r4.pure.test.js - GHL Batch R4 (W4.8 + W4.9: the app connectors D-A3-072..089 and D-A3-108 change a
// subscription's price). No database, no network: the request each connector action builds, the event each app's webhook
// turns into, the handshakes, the flags, and the Stripe / fake processor price swap against a fake fetch. Every R4 flag
// defaults OFF. Invented data only; the "secrets" are fixtures built at runtime.
// Run: node --test --test-concurrency=1 test/ghl-batch-r4.pure.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { config } = await import('../src/config.js');
const ac = await import('../src/crm/app-connectors-r4.js');
const { createStripe } = await import('../src/crm/processor/stripe.js');
const { createFake } = await import('../src/crm/processor/fake.js');

const KEYS = ['appConnectors', 'subChangePrice'];
after(() => { for (const k of KEYS) config.crm[k] = false; });
const SECRET = ['fixture', 'token', 'r4', 'abc123'].join('-');

test('R4 flags: both default off', () => {
  for (const k of KEYS) assert.equal(config.crm[k], false, k);
  assert.equal(ac.appConnectorsOn(), false);
});

test('the catalog: 18 apps, one per row D-A3-072..089, each with at least one action and a trigger path', () => {
  assert.equal(ac.APP_KEYS.length, 18);
  const rows = ac.APP_KEYS.map((k) => ac.APPS[k].row).sort();
  const want = Array.from({ length: 18 }, (_, i) => `D-A3-0${72 + i}`);
  assert.deepEqual(rows, want);
  for (const k of ac.APP_KEYS) {
    const a = ac.APPS[k];
    assert.ok(a.label && Object.keys(a.actions).length >= 1, k);
    assert.ok(typeof a.parse === 'function' || a.parse === undefined, k);
    for (const [ak, act] of Object.entries(a.actions)) assert.ok(act.label && Array.isArray(act.fields), `${k}.${ak}`);
  }
  const cat = ac.appCatalog();
  assert.equal(cat.length, 18);
  assert.deepEqual(JSON.parse(JSON.stringify(cat)), cat, 'the catalog is plain data for the page and MCP');
});

// One real request per app: method, URL, the auth header the vendor documents, and the body.
const CASES = [
  ['airtable', 'create_record', { base_id: 'appABC123', table: 'Leads', Name: 'Pat Roof', Email: 'pat@example.com' }, (r) => {
    assert.equal(r.method, 'POST'); assert.equal(r.url, 'https://api.airtable.com/v0/appABC123/Leads');
    assert.equal(r.headers.Authorization, `Bearer ${SECRET}`); assert.deepEqual(JSON.parse(r.body), { fields: { Name: 'Pat Roof', Email: 'pat@example.com' }, typecast: true });
  }],
  ['apify', 'run_actor', { actor_id: 'apify~web-scraper', startUrls: 'https://example.com' }, (r) => {
    assert.equal(r.url, 'https://api.apify.com/v2/acts/apify~web-scraper/runs'); assert.equal(r.headers.Authorization, `Bearer ${SECRET}`);
    assert.deepEqual(JSON.parse(r.body), { startUrls: 'https://example.com' });
  }],
  ['asana', 'create_task', { project_gid: '1201', name: 'Call Pat', notes: 'Roof leak' }, (r) => {
    assert.equal(r.url, 'https://app.asana.com/api/1.0/tasks'); assert.deepEqual(JSON.parse(r.body), { data: { name: 'Call Pat', notes: 'Roof leak', projects: ['1201'] } });
  }],
  ['basecamp', 'create_todo', { project_id: '12', todolist_id: '34', content: 'Order shingles' }, (r) => {
    assert.equal(r.url, 'https://3.basecampapi.com/999/buckets/12/todolists/34/todos.json'); assert.match(r.headers['User-Agent'], /RankHub/);
    assert.equal(JSON.parse(r.body).content, 'Order shingles');
  }],
  ['calcom', 'create_booking', { event_type_id: '42', start: '2026-12-03T15:00:00Z', name: 'Pat', email: 'pat@example.com', time_zone: 'America/New_York' }, (r) => {
    assert.equal(r.url, 'https://api.cal.com/v2/bookings'); assert.equal(r.headers['cal-api-version'], '2024-08-13');
    assert.deepEqual(JSON.parse(r.body), { start: '2026-12-03T15:00:00Z', eventTypeId: 42, attendee: { name: 'Pat', email: 'pat@example.com', timeZone: 'America/New_York' } });
  }],
  ['calendly', 'single_use_link', { event_type_uri: 'https://api.calendly.com/event_types/AAA' }, (r) => {
    assert.equal(r.url, 'https://api.calendly.com/scheduling_links');
    assert.deepEqual(JSON.parse(r.body), { max_event_count: 1, owner: 'https://api.calendly.com/event_types/AAA', owner_type: 'EventType' });
  }],
  ['clickup', 'create_task', { list_id: '900', name: 'Inspect roof', description: 'From RankHub' }, (r) => {
    assert.equal(r.url, 'https://api.clickup.com/api/v2/list/900/task'); assert.equal(r.headers.Authorization, SECRET, 'ClickUp takes the raw token');
  }],
  ['fathom', 'list_meetings', {}, (r) => {
    assert.equal(r.method, 'GET'); assert.equal(r.url, 'https://api.fathom.ai/external/v1/meetings'); assert.equal(r.headers['X-Api-Key'], SECRET); assert.equal(r.body, undefined);
  }],
  ['housecallpro', 'create_customer', { first_name: 'Pat', last_name: 'Roof', email: 'pat@example.com' }, (r) => {
    assert.equal(r.url, 'https://api.housecallpro.com/customers'); assert.equal(r.headers.Authorization, `Token ${SECRET}`);
    assert.deepEqual(JSON.parse(r.body), { first_name: 'Pat', last_name: 'Roof', email: 'pat@example.com' });
  }],
  ['hubspot', 'upsert_contact', { email: 'pat@example.com', firstname: 'Pat' }, (r) => {
    assert.equal(r.url, 'https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert');
    assert.deepEqual(JSON.parse(r.body), { inputs: [{ idProperty: 'email', id: 'pat@example.com', properties: { email: 'pat@example.com', firstname: 'Pat' } }] });
  }],
  ['jotform', 'add_submission', { form_id: '2301', 3: 'Pat', 4: 'pat@example.com' }, (r) => {
    assert.equal(r.url, 'https://api.jotform.com/form/2301/submissions'); assert.equal(r.headers.APIKEY, SECRET);
    assert.equal(r.headers['Content-Type'], 'application/x-www-form-urlencoded'); assert.equal(r.body, 'submission%5B3%5D=Pat&submission%5B4%5D=pat%40example.com');
  }],
  ['klaviyo', 'upsert_profile', { email: 'pat@example.com', first_name: 'Pat' }, (r) => {
    assert.equal(r.url, 'https://a.klaviyo.com/api/profile-import'); assert.equal(r.headers.Authorization, `Klaviyo-API-Key ${SECRET}`); assert.ok(r.headers.revision);
    assert.deepEqual(JSON.parse(r.body), { data: { type: 'profile', attributes: { email: 'pat@example.com', first_name: 'Pat' } } });
  }],
  ['linear', 'create_issue', { team_id: 'team-1', title: 'Fix gutter', description: 'x' }, (r) => {
    assert.equal(r.url, 'https://api.linear.app/graphql'); assert.equal(r.headers.Authorization, SECRET);
    const b = JSON.parse(r.body); assert.match(b.query, /issueCreate/); assert.deepEqual(b.variables, { input: { teamId: 'team-1', title: 'Fix gutter', description: 'x' } });
  }],
  ['monday', 'create_item', { board_id: '777', item_name: 'Pat Roof', status: 'New' }, (r) => {
    assert.equal(r.url, 'https://api.monday.com/v2'); const b = JSON.parse(r.body);
    assert.match(b.query, /create_item/); assert.deepEqual(b.variables, { board: '777', name: 'Pat Roof', cols: JSON.stringify({ status: 'New' }) });
  }],
  ['notion', 'create_page', { database_id: 'db1', title: 'Pat Roof' }, (r) => {
    assert.equal(r.url, 'https://api.notion.com/v1/pages'); assert.equal(r.headers['Notion-Version'], '2022-06-28');
    assert.deepEqual(JSON.parse(r.body), { parent: { database_id: 'db1' }, properties: { Name: { title: [{ text: { content: 'Pat Roof' } }] } } });
  }],
  ['todoist', 'create_task', { content: 'Call Pat', due_string: 'tomorrow' }, (r) => {
    assert.equal(r.url, 'https://api.todoist.com/api/v1/tasks'); assert.deepEqual(JSON.parse(r.body), { content: 'Call Pat', due_string: 'tomorrow' });
  }],
];
test('buildRequest: one real vendor request per app, the secret only in the auth header', () => {
  for (const [app, action, inputs, check] of CASES) {
    const r = ac.buildRequest(app, action, inputs, { secret: SECRET, settings: app === 'basecamp' ? { account_id: '999' } : {} });
    check(r);
    assert.ok(!String(r.body ?? '').includes(SECRET), `${app}: the secret is never in the body`);
  }
});

test('Google Forms / Google Contacts go through the owner\'s Apps Script web app (substitute), with the shared secret in the body', () => {
  const settings = { script_url: 'https://script.google.com/macros/s/AKfyc_fixture/exec' };
  const r = ac.buildRequest('google_contacts', 'create_contact', { name: 'Pat Roof', email: 'pat@example.com' }, { secret: SECRET, settings });
  assert.equal(r.method, 'POST'); assert.equal(r.url, settings.script_url);
  assert.deepEqual(JSON.parse(r.body), { secret: SECRET, app: 'google_contacts', action: 'create_contact', inputs: { name: 'Pat Roof', email: 'pat@example.com' } });
  const f = ac.buildRequest('google_forms', 'submit_response', { form_id: '1FAIpQ', 'Your name': 'Pat' }, { secret: SECRET, settings });
  assert.equal(JSON.parse(f.body).action, 'submit_response');
  assert.throws(() => ac.buildRequest('google_forms', 'submit_response', { form_id: 'x' }, { secret: SECRET, settings: { script_url: 'https://evil.example/exec' } }), /script\.google\.com/);
  for (const k of ['google_forms', 'google_contacts']) assert.match(ac.APPS[k].script, /function doPost\(e\)/);
});

test('buildRequest refuses a missing required input, an unknown action, and encodes path values (no traversal)', () => {
  assert.throws(() => ac.buildRequest('asana', 'create_task', { name: 'x' }, { secret: SECRET, settings: {} }), (e) => e.statusCode === 400 && /project_gid/.test(e.message));
  assert.throws(() => ac.buildRequest('asana', 'explode', {}, { secret: SECRET, settings: {} }), /Unknown action/);
  assert.throws(() => ac.buildRequest('nope', 'x', {}, { secret: SECRET, settings: {} }), /Unknown app/);
  const r = ac.buildRequest('clickup', 'create_task', { list_id: '../../user', name: 'x' }, { secret: SECRET, settings: {} });
  assert.equal(r.url, 'https://api.clickup.com/api/v2/list/..%2F..%2Fuser/task');
  assert.equal(new URL(r.url).host, 'api.clickup.com');
});

test('parseAppEvent: each vendor payload becomes an event key, a contact email, and flat data', () => {
  const ev = (app, body, headers = {}) => ac.parseAppEvent(app, body, headers);
  let e = ev('calendly', { event: 'invitee.created', payload: { email: 'Pat@Example.com', name: 'Pat Roof' } });
  assert.equal(e.event_key, 'invitee.created'); assert.equal(e.email, 'pat@example.com'); assert.equal(e.name, 'Pat Roof');
  e = ev('calcom', { triggerEvent: 'BOOKING_CREATED', payload: { attendees: [{ email: 'cal@example.com', name: 'Cal' }] } });
  assert.equal(e.event_key, 'BOOKING_CREATED'); assert.equal(e.email, 'cal@example.com');
  e = ev('hubspot', [{ subscriptionType: 'contact.creation', objectId: 51 }]);
  assert.equal(e.event_key, 'contact.creation'); assert.equal(e.data.objectId, '51');
  e = ev('jotform', { formID: '2301', submissionID: '9', rawRequest: JSON.stringify({ q3_name: 'Jo', q4_email: 'jo@example.com' }) });
  assert.equal(e.event_key, 'form.submitted'); assert.equal(e.email, 'jo@example.com'); assert.equal(e.data.formID, '2301');
  e = ev('linear', { action: 'create', type: 'Issue', data: { id: 'i1', title: 'Leak' } });
  assert.equal(e.event_key, 'Issue.create');
  e = ev('asana', { events: [{ action: 'added', resource: { resource_type: 'task', gid: '7' } }] });
  assert.equal(e.event_key, 'task.added');
  e = ev('todoist', { event_name: 'item:added', event_data: { content: 'x' } });
  assert.equal(e.event_key, 'item:added');
  e = ev('apify', { eventType: 'ACTOR.RUN.SUCCEEDED', eventData: { actorRunId: 'r1' } });
  assert.equal(e.event_key, 'ACTOR.RUN.SUCCEEDED'); assert.equal(e.data['eventData.actorRunId'], 'r1');
  e = ev('monday', { event: { type: 'create_pulse', pulseName: 'Pat' } });
  assert.equal(e.event_key, 'create_pulse');
  e = ev('housecallpro', { event: 'customer.created', customer: { email: 'hcp@example.com', mobile_number: '859-555-0100' } });
  assert.equal(e.email, 'hcp@example.com'); assert.equal(e.phone, '8595550100');
  e = ev('google_forms', { event: 'form.submitted', respondent_email: 'gf@example.com', answers: { 'Your name': 'G' } });
  assert.equal(e.event_key, 'form.submitted'); assert.equal(e.email, 'gf@example.com');
  e = ev('airtable', { base: { id: 'appX' }, webhook: { id: 'achW' }, timestamp: '2026-11-30T00:00:00.000Z' });
  assert.equal(e.event_key, 'webhook.notification');
  e = ev('fathom', { meeting_title: 'Roof call', calendar_invitees: [{ email: 'fa@example.com' }] });
  assert.equal(e.event_key, 'new_meeting'); assert.equal(e.email, 'fa@example.com');
  for (const k of Object.keys(e.data)) assert.match(k, /^[A-Za-z0-9_ .-]{1,40}$/);
});

test('handshakes: Asana X-Hook-Secret is echoed, monday challenge is echoed, Notion verification is acknowledged', () => {
  const a = ac.parseAppEvent('asana', {}, { 'x-hook-secret': 'hs-123' });
  assert.deepEqual(a.handshake, { headers: { 'X-Hook-Secret': 'hs-123' }, body: {}, keep: 'hs-123' });
  const m = ac.parseAppEvent('monday', { challenge: 'abc' }, {});
  assert.deepEqual(m.handshake, { body: { challenge: 'abc' } });
  const n = ac.parseAppEvent('notion', { verification_token: 'secret_v' }, {});
  assert.deepEqual(n.handshake, { body: { received: true }, keep: 'secret_v' });
});

test('maskSecret shows only the last 4', () => {
  assert.equal(ac.maskSecret('abcdefgh1234'), '••••1234');
  assert.equal(ac.maskSecret('abc'), '••••');
});

// ---------- D-A3-108: change the price on a subscription ----------
test('Stripe updateSubscription with a new price: a product for the new name, the item swapped in place, prorated', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? new URLSearchParams(init.body) : null });
    if (init.method === 'GET') return { ok: true, status: 200, json: async () => ({ id: 'sub_1', status: 'active', items: { data: [{ id: 'si_1', quantity: 2 }] } }) };
    if (url.endsWith('/products')) return { ok: true, status: 200, json: async () => ({ id: 'prod_new' }) };
    return { ok: true, status: 200, json: async () => ({ id: 'sub_1', status: 'active', current_period_end: 1800000000, items: { data: [{ id: 'si_1', quantity: 2 }] } }) };
  };
  const st = createStripe({ secretKey: ['sk', 'test', 'abcdefghijklmnop1234'].join('_'), fetchImpl });
  const r = await st.updateSubscription({ ref: 'sub_1', price: { name: 'Roof care plus', amount_cents: 4000, recurring: { unit: 'month', count: 1 } }, idempotencyKey: 'k1' });
  assert.equal(r.ref, 'sub_1');
  const prod = calls.find((c) => c.url.endsWith('/products'));
  assert.equal(prod.body.get('name'), 'Roof care plus');
  const upd = calls.find((c) => c.method === 'POST' && /\/subscriptions\/sub_1$/.test(c.url));
  assert.equal(upd.body.get('items[0][id]'), 'si_1');
  assert.equal(upd.body.get('items[0][price_data][product]'), 'prod_new');
  assert.equal(upd.body.get('items[0][price_data][unit_amount]'), '4000');
  assert.equal(upd.body.get('items[0][price_data][recurring][interval]'), 'month');
  assert.equal(upd.body.get('items[0][price_data][currency]'), 'usd');
  assert.equal(upd.body.get('proration_behavior'), 'create_prorations');
});

test('fake processor: a price swap is recorded and kept on the fake subscription', async () => {
  const f = createFake();
  const s = await f.createSubscription({ customerRef: 'cus_x', paymentMethodRef: 'pm_fake_visa', name: 'Plan', amount_cents: 2500, quantity: 1, recurring: { unit: 'month', count: 1 }, idempotencyKey: 'a' });
  await f.updateSubscription({ ref: s.ref, price: { name: 'Plus', amount_cents: 4000, recurring: { unit: 'month', count: 1 } }, idempotencyKey: 'b' });
  assert.equal(f.state.subs.get(s.ref).amount_cents, 4000);
  assert.equal(f.state.subs.get(s.ref).name, 'Plus');
});
