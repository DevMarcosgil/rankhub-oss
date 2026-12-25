// test/address-autocomplete.test.js — address autocomplete on the three plain-text address boxes (Roofr parity rows RX-w1-14,
// RX-w2-23, RX-w7-13): the new-job dialog, the contact address, the public Instant Estimator. Covers the shared client
// component's pure rules (3 characters, 300 ms debounce, what a pick fills), the shared geocoder path (cache, queue, off
// switch), the signed-in lookup route, the public estimator lookup route (token, per-address and per-link limits, no key),
// and that each of the three views loads the one component.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GEOCODE_ENABLED = '1';
delete process.env.GOOGLE_MAPS_API_KEY;
const ok = await dbAvailable();
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');
const { isPublicPath } = await import('../src/security.js');
const { addressDeps } = await import('../src/routes/address-suggest.js');
const { suggestAddresses, clearSuggestCache, clearGeocodeCache } = await import('../src/field/jobs-org.js');
const S = await import('../src/field/address-suggest.js');
const C = await import('../public/address-autocomplete.js');

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); clearSuggestCache(); clearGeocodeCache(); });

const ROW = { label: '104 Bolton Ave, Richmond, KY 40475', address: '104 Bolton Ave', city: 'Richmond', state: 'KY', postal: '40475', lat: 37.7, lng: -84.3 };
const stub = (rows = [ROW]) => { const calls = []; addressDeps.suggest = async (t) => { calls.push(t); return rows; }; addressDeps.enabled = () => true; return calls; };
const restoreDeps = () => { addressDeps.suggest = (t) => suggestAddresses(t); addressDeps.enabled = () => true; };

// ---------- the shared client component: pure rules ----------

test('a lookup needs 3 characters (spaces do not count)', () => {
  assert.equal(C.MIN_CHARS, 3);
  assert.equal(C.shouldLookup('10'), false);
  assert.equal(C.shouldLookup('  1 '), false);
  assert.equal(C.shouldLookup(''), false);
  assert.equal(C.shouldLookup(null), false);
  assert.equal(C.shouldLookup('104'), true);
  assert.equal(S.queryOk('ab'), false);
  assert.equal(S.queryOk(' 104 '), true);
});

test('typing is debounced 300 ms: a burst makes one call, with the last text', () => {
  assert.ok(C.DEBOUNCE_MS >= 300);
  let now = 0; const pending = []; const calls = [];
  const timers = { setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; pending.push(t); return t; }, clearTimeout: (t) => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); } };
  const run = (to) => { now = to; for (const t of pending.filter((x) => x.at <= now)) { pending.splice(pending.indexOf(t), 1); t.fn(); } };
  const d = C.debounce((v) => calls.push(v), C.DEBOUNCE_MS, timers);
  d('104'); now = 100; d('104 B'); now = 200; d('104 Bolton');
  run(499); assert.deepEqual(calls, [], 'nothing before 300 ms of quiet');
  run(500); assert.deepEqual(calls, ['104 Bolton']);
  d('x'); d.cancel(); run(5000); assert.deepEqual(calls, ['104 Bolton'], 'cancel drops a pending call');
});

test('address suggestions use the browser as the receiver for both native timers', (t) => {
  // Browsers reject calls on a plain object even though Node accepts them.
  const pending = new Set();
  t.mock.method(globalThis, 'setTimeout', function () {
    assert.ok(this === globalThis, 'setTimeout needs the browser receiver');
    const id = Symbol('timer');
    pending.add(id);
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', function (id) {
    assert.ok(this === globalThis, 'clearTimeout needs the browser receiver');
    pending.delete(id);
  });
  const lookup = C.debounce(() => {});
  lookup('104');
  lookup('104 B');
  assert.equal(pending.size, 1);
  lookup.cancel();
  assert.equal(pending.size, 0);
});

test('a pick fills the address box, and city / state / zip where the form has them', () => {
  assert.deepEqual(C.planFill(ROW, { city: true, state: true, zip: true }), { main: '104 Bolton Ave', fields: { city: 'Richmond', state: 'KY', zip: '40475' } });
  assert.deepEqual(C.planFill(ROW, {}), { main: '104 Bolton Ave, Richmond, KY 40475', fields: {} }, 'no other fields: the whole address goes in the box');
  assert.deepEqual(C.planFill(ROW, { city: true }), { main: '104 Bolton Ave', fields: { city: 'Richmond' } });
  assert.equal(C.lookupUrl('page:address', '/estimate/abc/'), '/estimate/abc/address');
  assert.equal(C.lookupUrl('/address/suggest', '/field/board'), '/address/suggest');
});

test('the component attaches to a marked box, fills the form on a pick, and a failed lookup leaves a plain text box', async () => {
  const listeners = {}; const mk = (extra = {}) => ({ dataset: {}, listeners: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, dispatchEvent() {}, ...extra });
  const city = mk({ value: '' }); const state = mk({ value: '' }); const zip = mk({ value: '' });
  const li = []; const list = { children: li, style: {}, setAttribute() {}, appendChild(c) { li.push(c); }, set textContent(_) { li.length = 0; }, hidden: true };
  const doc = { createElement: (t) => (t === 'ul' ? list : mk({ style: {} })), body: { appendChild() {} } };
  const win = { location: { pathname: '/field/board' }, addEventListener() {}, setTimeout, scrollX: 0, scrollY: 0 };
  const input = mk({ value: '104 Bolton', dataset: { addressAutocomplete: '/address/suggest', addrCity: 'city', addrState: 'state', addrZip: 'postal' }, form: { elements: { city, state, postal: zip } }, getBoundingClientRect: () => ({ left: 0, bottom: 0, width: 100 }) });
  const urls = [];
  const fetcher = async (u) => { urls.push(u); return { ok: true, json: async () => ({ suggestions: [ROW] }) }; };
  const handle = C.attach(input, { fetcher, doc, win });
  assert.ok(handle); assert.equal(input.attrs.autocomplete, 'off');
  assert.equal(C.attach(input, { fetcher, doc, win }), null, 'a box attaches once');
  input.listeners.input[0]({}); // typed; the debounce runs on the real timer
  await new Promise((r) => setTimeout(r, C.DEBOUNCE_MS + 60));
  assert.equal(urls.length, 1); assert.match(urls[0], /^\/address\/suggest\?q=104%20Bolton$/);
  assert.equal(li.length, 1);
  li[0].listeners.mousedown[0]({ preventDefault() {} });
  assert.equal(input.value, '104 Bolton Ave'); assert.equal(city.value, 'Richmond'); assert.equal(state.value, 'KY'); assert.equal(zip.value, '40475');
  // must fail-safe: a lookup that errors changes nothing and throws nothing
  const bad = mk({ value: '999 Nowhere', dataset: { addressAutocomplete: '/address/suggest' }, getBoundingClientRect: () => ({ left: 0, bottom: 0, width: 1 }) });
  C.attach(bad, { fetcher: async () => { throw new Error('offline'); }, doc, win });
  bad.listeners.input[0]({});
  await new Promise((r) => setTimeout(r, C.DEBOUNCE_MS + 60));
  assert.equal(bad.value, '999 Nowhere');
  void listeners;
});

test('two characters never reach the network', async () => {
  const urls = []; const mk = (extra = {}) => ({ dataset: {}, listeners: {}, setAttribute() {}, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }, ...extra });
  const list = { children: [], style: {}, setAttribute() {}, appendChild() {}, hidden: true };
  const input = mk({ value: '10', dataset: { addressAutocomplete: '/address/suggest' } });
  C.attach(input, { fetcher: async (u) => { urls.push(u); return { ok: true, json: async () => ({ suggestions: [] }) }; }, doc: { createElement: () => list, body: { appendChild() {} } }, win: { location: { pathname: '/' }, addEventListener() {}, setTimeout } });
  input.listeners.input[0]({});
  await new Promise((r) => setTimeout(r, C.DEBOUNCE_MS + 60));
  assert.deepEqual(urls, []);
});

// ---------- the geocoder path (src/field/jobs-org.js suggestAddresses) ----------

const NOM = [{ lat: '37.7479', lon: '-84.2947', address: { house_number: '104', road: 'Bolton Ave', city: 'Richmond', state: 'Kentucky', 'ISO3166-2-lvl4': 'US-KY', postcode: '40475' } }, { lat: '1', lon: '2', address: { city: 'No street' } }];
const fakeFetch = (calls, body = NOM) => async (url, opts) => { calls.push({ url: String(url), opts }); return { ok: true, status: 200, json: async () => body }; };

test('Nominatim answers become suggestions with a two-letter state; a result with no street is dropped; the answer is cached', async () => {
  const calls = []; const opts = { fetcher: fakeFetch(calls), sleep: async () => {}, now: () => 1_000_000 };
  const rows = await suggestAddresses('104 Bolton', opts);
  assert.deepEqual(rows, [{ label: '104 Bolton Ave, Richmond, KY 40475', address: '104 Bolton Ave', city: 'Richmond', state: 'KY', postal: '40475', lat: 37.7479, lng: -84.2947 }]);
  assert.match(calls[0].url, /nominatim\.openstreetmap\.org\/search/); assert.match(calls[0].url, /addressdetails=1/); assert.match(calls[0].url, /countrycodes=us/);
  assert.match(calls[0].opts.headers['User-Agent'], /RankHub/);
  await suggestAddresses('  104   BOLTON ', opts);
  assert.equal(calls.length, 1, 'the same text (any case or spacing) is served from the cache, not the geocoder');
});

test('Google answers are read the same way, and its key never leaves in a suggestion', async () => {
  process.env.GOOGLE_MAPS_API_KEY = 'test-key-not-real';
  try {
    const calls = [];
    const body = { status: 'OK', results: [{ address_components: [{ types: ['street_number'], long_name: '104', short_name: '104' }, { types: ['route'], long_name: 'Bolton Avenue', short_name: 'Bolton Ave' }, { types: ['locality'], long_name: 'Richmond', short_name: 'Richmond' }, { types: ['administrative_area_level_1'], long_name: 'Kentucky', short_name: 'KY' }, { types: ['postal_code'], long_name: '40475', short_name: '40475' }], geometry: { location: { lat: 37.7479, lng: -84.2947 } } }, { address_components: [{ types: ['locality'], long_name: 'Richmond', short_name: 'Richmond' }] }] };
    const rows = await suggestAddresses('104 Bolton', { fetcher: fakeFetch(calls, body) });
    assert.equal(rows.length, 1); assert.equal(rows[0].state, 'KY'); assert.equal(rows[0].address, '104 Bolton Avenue');
    assert.equal(JSON.stringify(rows).includes('test-key-not-real'), false);
  } finally { delete process.env.GOOGLE_MAPS_API_KEY; }
});

test('lookups are off when geocoding is off, and under 3 characters; neither calls the geocoder', async () => {
  const calls = [];
  assert.deepEqual(await suggestAddresses('ab', { fetcher: fakeFetch(calls) }), []);
  process.env.GEOCODE_ENABLED = '0';
  try { assert.deepEqual(await suggestAddresses('104 Bolton', { fetcher: fakeFetch(calls) }), []); } finally { process.env.GEOCODE_ENABLED = '1'; }
  assert.equal(calls.length, 0);
});

test('Nominatim lookups keep the one-request-a-second queue', async () => {
  let t = 5_000_000; const slept = []; const opts = { fetcher: fakeFetch([]), sleep: async (ms) => { slept.push(ms); t += ms; }, now: () => t };
  await suggestAddresses('first one', opts); await suggestAddresses('second one', opts);
  assert.ok(slept.length >= 1 && slept.every((ms) => ms > 0 && ms <= 1000), `waited between provider calls: ${slept}`);
});

// ---------- the routes ----------

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const email = `${crypto.randomBytes(4).toString('hex')}@addr.test`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: 'Addr WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Fixture Project', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, cookie: `rh_session=${session(userId, workspaceId)}` };
}

test('the signed-in lookup needs a login; signed in it answers; the 61st lookup in a minute is refused', async (ctx) => {
  const calls = stub();
  try {
    const t = await tenant();
    // Keep this burst in one fixed minute even on slow runners at a minute boundary.
    const now = Date.now();
    ctx.mock.method(Date, 'now', () => now);
    const anon = await createBrowser(app).get('/address/suggest?q=104%20Bolton');
    assert.notEqual(anon.statusCode, 200); assert.equal(calls.length, 0, 'a logged-out visitor never reaches the geocoder');
    const b = createBrowser(app, { cookie: t.cookie });
    const r = await b.get('/address/suggest?q=104%20Bolton'); assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { enabled: true, suggestions: [ROW] });
    assert.match(String(r.headers['cache-control']), /no-store/);
    assert.deepEqual((await b.get('/address/suggest?q=10')).json().suggestions, [], 'under 3 characters: nothing, and no geocoder call');
    assert.equal(calls.length, 1);
    // Both signed-in requests above count, even the short query.
    for (let i = 3; i <= 60; i++) assert.equal((await b.get('/address/suggest?q=104%20Bolton')).statusCode, 200);
    const last = await b.get('/address/suggest?q=104%20Bolton');
    assert.equal(calls.length, 59, 'the short and rate-limited queries never reach the geocoder');
    assert.equal(last.statusCode, 429); assert.ok(last.headers['retry-after']);
  } finally { restoreDeps(); }
});

test('a geocoder failure answers 200 with no suggestions, never a 500', async () => {
  addressDeps.enabled = () => true; addressDeps.suggest = async () => { throw new Error('Nominatim answered 503'); };
  try {
    const t = await tenant();
    const r = await createBrowser(app, { cookie: t.cookie }).get('/address/suggest?q=104%20Bolton');
    assert.equal(r.statusCode, 200); assert.deepEqual(r.json().suggestions, []);
  } finally { restoreDeps(); }
});

test('the public estimator lookup is open to a logged-out homeowner, but only for a live link', () => {
  const t = 'A'.repeat(43);
  assert.equal(isPublicPath(`/estimate/${t}/address`), true);
  assert.equal(isPublicPath('/address/suggest'), false, 'the signed-in route stays behind the login');
});

async function liveLink() {
  const t = await tenant();
  const link = await E.createEstimator(t.scope, { name: 'Fixture link' });
  return { ...t, token: link.token, id: link.id };
}

test('public estimator lookup: unknown token 404 with no geocoder call; live token answers; the key is never in the answer', async () => {
  const calls = stub();
  try {
    const { token } = await liveLink();
    const bad = await createBrowser(app).get(`/estimate/${'B'.repeat(43)}/address?q=104%20Bolton`);
    assert.equal(bad.statusCode, 404); assert.equal(calls.length, 0);
    const good = await createBrowser(app).get(`/estimate/${token}/address?q=104%20Bolton`);
    assert.equal(good.statusCode, 200, good.body); assert.deepEqual(good.json().suggestions, [ROW]);
    assert.doesNotMatch(good.body, /key|AIza|token/i);
    assert.match(String(good.headers['cache-control']), /no-store/);
    assert.equal(calls.length, 1);
    assert.equal((await createBrowser(app).get(`/estimate/${token}/embed/address?q=104%20Bolton`)).statusCode, 404, 'the embed page runs no scripts, so it has no lookup route');
    assert.equal(calls.length, 1);
  } finally { restoreDeps(); }
});

test('public estimator lookup is rate limited: 40 per address per 15 minutes (must fail past that)', async () => {
  const calls = stub();
  try {
    const { token } = await liveLink();
    const b = createBrowser(app); let first429 = 0;
    for (let i = 1; i <= 45; i++) { const r = await b.get(`/estimate/${token}/address?q=104%20Bolton`); if (r.statusCode === 429 && !first429) { first429 = i; assert.ok(r.headers['retry-after']); } }
    assert.equal(first429, 41, 'the 41st lookup from one address is the first refused');
    assert.equal(calls.length, 40, 'a refused lookup never reaches the geocoder');
  } finally { restoreDeps(); }
});

test('public estimator lookup has a limit for the whole link, whoever asks', async () => {
  const calls = stub();
  try {
    const { token, id } = await liveLink();
    // 300 an hour on the link overall: fill that counter, then a new visitor is still refused
    const { consumeRateLimit } = await import('../src/security.js');
    for (let i = 0; i < 300; i++) await consumeRateLimit(`estimate-address-link:${id}`, { limit: 300, seconds: 3600 });
    const r = await createBrowser(app).get(`/estimate/${token}/address?q=104%20Bolton`);
    assert.equal(r.statusCode, 429); assert.equal(calls.length, 0);
  } finally { restoreDeps(); }
});

// ---------- the three views load the one component ----------

test('the new-job dialog, the contact address and the public estimator each load the shared component', () => {
  const board = read('views/tools/field-board.ejs');
  assert.match(board, /static\/address-autocomplete\.js/);
  assert.match(board, /<input name="address" maxlength="255" data-address-autocomplete="\/address\/suggest">/);
  const contacts = read('views/tools/crm-contacts.ejs'); const field = read('views/partials/contact-field.ejs');
  assert.match(contacts, /static\/address-autocomplete\.js/);
  assert.match(field, /key === 'address_line1'/); assert.match(field, /data-address-autocomplete="\/address\/suggest" data-addr-city="city" data-addr-state="state" data-addr-zip="postal"/);
  const est = read('views/public/estimate.ejs');
  assert.match(est, /static\/address-autocomplete\.js/); assert.match(est, /data-address-autocomplete="page:address"/);
  assert.match(est, /locals\.embed/, 'the embed page (no scripts allowed) does not load it');
});

test('the public estimator page loads the component; its embed page does not', async () => {
  const { token } = await liveLink();
  const full = await createBrowser(app).get(`/estimate/${token}`);
  assert.equal(full.statusCode, 200);
  assert.match(full.body, /address-autocomplete\.js/); assert.match(full.body, /data-address-autocomplete="page:address"/);
  const embed = await createBrowser(app).get(`/estimate/${token}/embed`);
  assert.equal(embed.statusCode, 200);
  assert.doesNotMatch(embed.body, /address-autocomplete/);
});

test('the signed-in pages render the component: new-job form, contact add form', async () => {
  const t = await tenant();
  await setWorkspaceApps(t.workspaceId, ['field', 'crm'], { source: 'owner' });
  const b = createBrowser(app, { cookie: t.cookie });
  const board = await b.get(`/field/board?project=${t.projectId}`);
  assert.equal(board.statusCode, 200, board.body.slice(0, 300));
  assert.match(board.body, /address-autocomplete\.js/); assert.match(board.body, /data-address-autocomplete="\/address\/suggest"/);
  const contacts = await b.get(`/crm/contacts?project=${t.projectId}`);
  assert.equal(contacts.statusCode, 200, contacts.body.slice(0, 300));
  assert.match(contacts.body, /address-autocomplete\.js/); assert.match(contacts.body, /name="address_line1"[^>]*data-address-autocomplete="\/address\/suggest" data-addr-city="city"/);
});
