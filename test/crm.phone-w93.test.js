// test/crm.phone-w93.test.js: W9.3 (GHL parity phone rows): phone usage and cost from the texts and calls already in RankHub, with
// rates the owner types (GHL-748, D-A2-074), and number pools on a website snippet with a public visit endpoint (GHL-750).
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.phone-w93.test.js
// No carrier is called and no number is bought. Numbers are 555-01xx fixtures; visitors and keywords are made up.
// Each feature is checked: it works, the flag off leaves the old behaviour, another workspace and another project of the same
// workspace see nothing, a login that is not an owner or admin is refused, and the public endpoint gives one answer for unknown keys.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const P = await import('../src/crm/phone/store.js');
const BILL = await import('../src/crm/phone/billing.js');
const DNI = await import('../src/crm/phone/dni.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  config.crm.phoneBilling = false;
  config.crm.phoneDni = false;
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role, email = '' }) {
  const m = { workspaceId, userId, projectId, role, email, scope: { workspaceId, projectId, userId } };
  m.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  m.url = (extra = '') => `/crm/phone?format=json&project=${projectId}${extra}`;
  m.read = async (tab = 'overview', extra = '') => { const r = await m.b.get(m.url(`&tab=${tab}${extra}`)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  m.act = (payload) => m.b.post(m.url(), payload);
  m.must = async (payload) => { const r = await m.act(payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return m;
}
async function tenant(name = 'owner') {
  seq += 1;
  const email = `w93-${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `W93 ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w93-${seq}.example`]);
  return member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner', email });
}
async function secondProject(t, name = 'Second') {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `w93-second-${seq}-${Math.random().toString(36).slice(2, 6)}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: 'owner', email: t.email });
}
async function addMember(t) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w93-m${seq}@example.com`, 'Staff', hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: Number(r.insertId), projectId: t.projectId, role: 'member' });
}
let rowSeq = 5000;
async function text(t, { direction = 'outbound', status = 'sent', segments = 1, destination = '+15025550177', channel = 'sms', atDays = 0 }) {
  rowSeq += 1;
  await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, segments, created_at)
    VALUES (?,?,?,?,?,?,'','hello',?,?, NOW(3) - INTERVAL ? DAY)`, [t.workspaceId, t.projectId, rowSeq, channel, direction, destination, status, segments, atDays]);
}
let callSeq = 7000;
async function call(t, { duration = 90, direction = 'inbound', status = 'completed', peer = '+15025550199', atDays = 0 }) {
  callSeq += 1;
  await q(`INSERT INTO crm_call_sessions (workspace_id, project_id, direction, provider_call_sid, status, peer, started_at, duration_sec)
    VALUES (?,?,?,?,?,?, NOW(3) - INTERVAL ? DAY, ?)`, [t.workspaceId, t.projectId, direction, `CA${String(callSeq).padStart(32, '0')}`, status, peer, atDays, duration]);
}
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

// ---------------- phone usage and cost (GHL-748, D-A2-074) ----------------

test('usage: off unless CRM_PHONE_BILLING is set; the tab is absent and the page is as on main', async () => {
  const t = await tenant('off');
  const r = await t.read('usage');
  assert.equal(r.extra.tab, 'overview', 'the usage tab does not exist with the flag off');
  assert.equal('usage' in r.extra, false);
  const nav = (await t.read('overview')).head?.tabs || [];
  assert.equal(nav.some((x) => /Usage/.test(x.label)), false, 'no usage link in the tab bar');
  const csv = await t.b.get(`/crm/phone?format=csv&table=0&tab=usage&project=${t.projectId}`);
  assert.equal(csv.statusCode, 404, 'no CSV with the flag off');
});

test('usage: rates start empty, so a cost is never shown until the owner types one', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('empty');
  await text(t, { segments: 2 });
  await call(t, { duration: 61 });
  const u = (await t.read('usage')).extra.usage;
  assert.equal(u.rates.sms_segment_rate, null);
  assert.equal(u.rates.voice_minute_rate, null);
  assert.equal(u.totals.segments, 2, 'the units are counted');
  assert.equal(u.totals.minutes, 2, 'a 61-second call is two billable minutes (rounded up)');
  assert.equal(u.totals.sms_cost, null, 'no rate, no cost');
  assert.equal(u.totals.total_cost, null);
  assert.equal(u.rows.every((r) => r.cost === null), true, 'every transaction shows no cost either');
});

test('usage: counts texts and calls for the project and range only, and totals match the rows', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('math');
  const other = await tenant('other');
  const sister = await secondProject(t, 'Sister');
  await text(t, { status: 'sent', segments: 2 });
  await text(t, { status: 'delivered', segments: 1 });
  await text(t, { status: 'sent', segments: 0 }); // no segment count from the carrier: counted as unmetered, not as a segment
  await text(t, { status: 'failed', segments: 3 }); // never left: not billed
  await text(t, { status: 'draft', segments: 3 }); // a draft: not billed
  await text(t, { direction: 'inbound', status: 'received', segments: 1 });
  await text(t, { status: 'sent', segments: 4, channel: 'whatsapp' }); // WhatsApp is not metered here
  await text(t, { status: 'sent', segments: 1, atDays: 40 }); // outside the 30-day range
  await call(t, { duration: 90 }); // 2 minutes
  await call(t, { duration: 60, direction: 'outbound' }); // 1 minute
  await call(t, { duration: 0, status: 'missed' }); // a missed call: counted as a call, no minutes
  await call(t, { duration: 600, atDays: 40 }); // outside the range
  await text(other, { segments: 50 });
  await call(other, { duration: 3000 });
  await text(sister, { segments: 7 }); // another project of the same workspace
  await call(sister, { duration: 3000 });

  const u = (await t.read('usage')).extra.usage;
  assert.equal(u.totals.texts_out, 3, 'sent, delivered and unmetered (no failed, draft, WhatsApp or out-of-range text)');
  assert.equal(u.totals.segments_out, 3);
  assert.equal(u.totals.unmetered_out, 1);
  assert.equal(u.totals.texts_in, 1);
  assert.equal(u.totals.segments_in, 1);
  assert.equal(u.totals.segments, 4);
  assert.equal(u.totals.calls, 3, 'the old call is out of range; the sister project and the other workspace are not here');
  assert.equal(u.totals.calls_billable, 2);
  assert.equal(u.totals.minutes, 3, '90 s rounds up to 2, 60 s is 1');
  assert.equal(u.byDay.reduce((n, d) => n + d.minutes, 0), 3, 'the by-day table adds up to the total');
  assert.equal(u.rows.length, 4 + 3, 'every transaction is listed: four texts and three calls');
});

test('usage: with rates typed, the cost is units times rate, and a missing rate leaves its part unknown', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('cost');
  await text(t, { segments: 2 });
  await text(t, { segments: 1 });
  await call(t, { duration: 90 });
  await call(t, { duration: 60 });
  const saved = await t.must({ action: 'save-phone-rates', sms_segment_rate: '0.0100', voice_minute_rate: '', currency: 'usd' });
  assert.equal(saved.sms_segment_rate, 0.01);
  assert.equal(saved.voice_minute_rate, null, 'a blank rate stays unset');
  assert.equal(saved.currency, 'USD');
  let u = (await t.read('usage')).extra.usage;
  assert.equal(u.totals.sms_cost, 0.03, '3 segments at 0.01');
  assert.equal(u.totals.voice_cost, null, 'minutes are counted, but the call rate is not typed yet');
  assert.equal(u.totals.total_cost, null, 'the total waits for both rates');
  await t.must({ action: 'save-phone-rates', sms_segment_rate: '0.01', voice_minute_rate: '0.02' });
  u = (await t.read('usage')).extra.usage;
  assert.equal(u.totals.voice_cost, 0.06, '3 minutes at 0.02');
  assert.equal(u.totals.total_cost, 0.09);
  assert.ok(u.rows.some((r) => r.type === 'Call' && r.cost === 0.04), 'a 2-minute call costs 0.04');
  await t.must({ action: 'save-phone-rates', sms_segment_rate: '', voice_minute_rate: '' });
  u = (await t.read('usage')).extra.usage;
  assert.equal(u.rates.sms_segment_rate, null, 'blank clears a rate back to not set');
});

test('usage: rates are validated and only an owner or admin can type them', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('rates');
  assert.equal((await t.act({ action: 'save-phone-rates', sms_segment_rate: 'abc' })).statusCode, 400);
  assert.equal((await t.act({ action: 'save-phone-rates', sms_segment_rate: '0.12345' })).statusCode, 400, 'at most four decimals');
  assert.equal((await t.act({ action: 'save-phone-rates', sms_segment_rate: '-1' })).statusCode, 400, 'no negative rate');
  assert.equal((await t.act({ action: 'save-phone-rates', sms_segment_rate: '0.01', currency: 'DOLLARS' })).statusCode, 400);
  const staff = await addMember(t);
  const refused = await staff.act({ action: 'save-phone-rates', sms_segment_rate: '0.5' });
  assert.equal(refused.statusCode, 403, 'a member cannot type a rate');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_phone_rates WHERE workspace_id=?', [t.workspaceId]))[0].n, 0, 'nothing was saved');
});

test('usage: a member sees no money, and the CSV is refused for them', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('money');
  await text(t, { segments: 2 });
  const staff = await addMember(t);
  const r = await staff.read('usage');
  assert.equal(r.extra.usage, null, 'no figures for a member');
  const csv = await staff.b.get(`/crm/phone?format=csv&table=1&tab=usage&project=${t.projectId}`);
  assert.equal(csv.statusCode, 404, 'no transaction CSV for a member');
});

test('usage: the CSV has every transaction and the by-day table, formula-safe', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('csv');
  await text(t, { segments: 2, destination: '=HYPERLINK("x")' });
  await call(t, { duration: 61, peer: '+15025550123' });
  const txn = await t.b.get(`/crm/phone?format=csv&table=1&tab=usage&project=${t.projectId}`);
  assert.equal(txn.statusCode, 200, txn.body.slice(0, 200));
  assert.match(String(txn.headers['content-type']), /text\/csv/);
  const lines = txn.body.trim().split(/\r\n/);
  assert.match(lines[0], /^When,Type,Direction,Number,Status,Units,Unit,Rate \(USD\),Cost \(USD\)$/);
  assert.equal(lines.length, 3, 'header plus two transactions');
  assert.ok(lines.join('\n').includes("'=HYPERLINK"), 'a formula-looking number is neutralised with a leading apostrophe');
  const day = await t.b.get(`/crm/phone?format=csv&table=0&tab=usage&project=${t.projectId}`);
  assert.equal(day.statusCode, 200);
  assert.match(day.body.split(/\r\n/)[0], /^Day,Texts out,/);
});

test('usage: the page renders in HTML with the tab, the range links and the rate form', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('html');
  await text(t, { segments: 1 });
  const r = await t.b.get(`/crm/phone?project=${t.projectId}&tab=usage&range=7d`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.body, /Usage and cost/);
  assert.match(r.body, /name="sms_segment_rate"/);
  assert.match(r.body, /Set your rate/);
});

// ---------------- number pools on a website snippet (GHL-750) ----------------

async function pool(t, name = 'Google', source = 'google') {
  return (await P.createPool(t.scope, { name, tracking_source: source })).id;
}
async function numberIn(t, e164, poolId) {
  const { id } = await P.addNumber(t.scope, { e164, label: e164 });
  if (poolId) await P.updateNumber(t.scope, { number_id: id, pool_id: poolId });
  return Number(id);
}
async function makeKey(t, poolId) {
  const r = await t.must({ action: 'create-dni-key', pool_id: poolId });
  const key = /\/dni\/([a-f0-9]{32})\.js/.exec(r.snippet)[1];
  return { key, snippet: r.snippet, result: r };
}
const visit = (key, body, ip = '198.51.100.7') => app.inject({ method: 'POST', url: `/dni/${key}/visit`, remoteAddress: ip, headers: { 'content-type': 'text/plain;charset=UTF-8' }, payload: typeof body === 'string' ? body : JSON.stringify(body) });

test('pool snippet: off unless CRM_PHONE_DNI is set; the public routes do not answer and the Phone page is as on main', async () => {
  const t = await tenant('dnioff');
  const pid = await pool(t);
  await numberIn(t, '+15025550120', pid);
  assert.equal((await t.act({ action: 'create-dni-key', pool_id: pid })).statusCode, 409, 'refused while the flag is off');
  const r = await t.read('numbers');
  assert.equal(r.extra.dniOn, undefined, 'no snippet controls');
  const pools = r.extra.pools;
  assert.equal(pools.length, 1);
  assert.equal('has_snippet' in pools[0], false);
  assert.equal('dni_key_hash' in pools[0], false, 'the key hash never reaches the page');
  const js = await app.inject({ method: 'GET', url: `/dni/${'a'.repeat(32)}.js` });
  assert.notEqual(js.statusCode, 200, 'the script is not served with the flag off');
  const v = await visit('a'.repeat(32), { visitor: 'visitor-001' });
  assert.notEqual(v.statusCode, 200, 'the visit endpoint does not answer with the flag off');
});

test('pool snippet: the owner creates a key; only its hash is stored; a second key replaces the first; a member cannot', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('key');
  const pid = await pool(t);
  const first = await makeKey(t, pid);
  assert.match(first.snippet, /^<script src="[^"]+\/dni\/[a-f0-9]{32}\.js" async><\/script>$/);
  const [row] = await q('SELECT dni_key_hash FROM crm_number_pools WHERE id=?', [pid]);
  assert.equal(row.dni_key_hash, sha(first.key), 'the hash is stored');
  assert.notEqual(row.dni_key_hash, first.key, 'the key is not stored');
  assert.equal((await t.read('numbers')).extra.pools[0].has_snippet, true);
  const second = await makeKey(t, pid);
  assert.notEqual(second.key, first.key);
  assert.equal((await visit(first.key, { visitor: 'visitor-001' })).json().number, null, 'the replaced key stops working');
  const staff = await addMember(t);
  assert.equal((await staff.act({ action: 'create-dni-key', pool_id: pid })).statusCode, 403, 'a member cannot create a key');
});

test('pool snippet: another workspace or project cannot create a key for this pool', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('scope');
  const their = await tenant('theirs');
  const pid = await pool(t);
  assert.equal((await their.act({ action: 'create-dni-key', pool_id: pid })).statusCode, 404, 'another workspace');
  const sister = await secondProject(t);
  assert.equal((await sister.act({ action: 'create-dni-key', pool_id: pid })).statusCode, 404, 'another project of the same workspace');
});

test('pool snippet: a visitor gets one pool number, the same one every time; the visit is written with the keyword and source, cleaned', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('visit');
  const pid = await pool(t, 'Google', 'google');
  const n1 = await numberIn(t, '+15025550121', pid);
  const n2 = await numberIn(t, '+15025550122', pid);
  const { key } = await makeKey(t, pid);
  const res = await visit(key, { visitor: 'visitor-0001', keyword: 'roof <b>repair</b>', source: 'GBP', page: '/roof?ref=1' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(Object.keys(body), ['number'], 'the answer carries the number and nothing else');
  assert.match(body.number.e164, /^\+1502555012[12]$/);
  const again = (await visit(key, { visitor: 'visitor-0001' })).json();
  assert.equal(again.number.e164, body.number.e164, 'the same visitor always gets the same number');
  const [v] = await q('SELECT pool_id, number_id, keyword, source, page, visitor_hash FROM crm_number_visits WHERE workspace_id=? ORDER BY id LIMIT 1', [t.workspaceId]);
  assert.equal(Number(v.pool_id), Number(pid));
  assert.ok([n1, n2].includes(Number(v.number_id)), 'the visit is written against one of the pool numbers');
  assert.equal(v.keyword.includes('<'), false, 'markup is removed from the keyword');
  assert.equal(v.source, 'gbp', 'the source is lower-cased');
  assert.equal(v.page, '', 'a page with a query string is not stored');
  assert.notEqual(v.visitor_hash, 'visitor-0001', 'the visitor is hashed');
});

test('pool snippet: one answer for every unknown or unusable case, and the same script for every key', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('same');
  const empty = await pool(t, 'No numbers');
  const { key: emptyKey } = await makeKey(t, empty);
  const unknown = (await visit('f'.repeat(32), { visitor: 'visitor-0001' }));
  const noNumbers = (await visit(emptyKey, { visitor: 'visitor-0001' }));
  assert.equal(unknown.statusCode, 200);
  assert.equal(unknown.body, noNumbers.body, 'an unknown key and a pool with no numbers look the same');
  assert.equal(unknown.body, '{"number":null}');
  const badVisitor = await visit(emptyKey, { visitor: 'x' });
  assert.equal(badVisitor.body, '{"number":null}', 'a visitor id that does not fit is answered like no number');
  const notJson = await visit(emptyKey, 'not json at all');
  assert.equal(notJson.statusCode, 200, 'a body that is not JSON is not an error');
  const scriptKnown = await app.inject({ method: 'GET', url: `/dni/${emptyKey}.js` });
  const scriptUnknown = await app.inject({ method: 'GET', url: `/dni/${'e'.repeat(32)}.js` });
  assert.equal(scriptKnown.statusCode, 200);
  assert.equal(scriptKnown.body, scriptUnknown.body, 'the script does not depend on the key');
  assert.match(String(scriptKnown.headers['content-type']), /javascript/);
  assert.equal(scriptKnown.body.includes(emptyKey), false, 'the script carries no key of its own');
});

test('pool snippet: a key only ever answers with its own pool, across workspaces and projects', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('iso');
  const theirs = await tenant('iso-theirs');
  const sister = await secondProject(t, 'Sister');
  const pa = await pool(t, 'Mine');
  const pb = await pool(theirs, 'Theirs');
  const ps = await pool(sister, 'Sister pool');
  const mine = await numberIn(t, '+15025550131', pa);
  const their = await numberIn(theirs, '+15025550141', pb);
  const sisterNum = await numberIn(sister, '+15025550151', ps);
  const kMine = await makeKey(t, pa);
  const kTheirs = await makeKey(theirs, pb);
  const kSister = await makeKey(sister, ps);
  assert.equal((await visit(kTheirs.key, { visitor: 'visitor-0002' })).json().number.e164, '+15025550141');
  assert.equal((await visit(kMine.key, { visitor: 'visitor-0002' })).json().number.e164, '+15025550131');
  assert.equal((await visit(kSister.key, { visitor: 'visitor-0002' })).json().number.e164, '+15025550151');
  const rows = await q('SELECT workspace_id, project_id, number_id FROM crm_number_visits ORDER BY id');
  assert.equal(rows.length, 3);
  assert.equal(rows.every((r) => Number(r.workspace_id) === Number(t.workspaceId) || Number(r.workspace_id) === Number(theirs.workspaceId)), true);
  assert.ok(rows.some((r) => Number(r.number_id) === mine) && rows.some((r) => Number(r.number_id) === their) && rows.some((r) => Number(r.number_id) === sisterNum));
  const leak = await q('SELECT COUNT(*) AS n FROM crm_number_visits WHERE workspace_id=? AND number_id=?', [theirs.workspaceId, mine]);
  assert.equal(Number(leak[0].n), 0, 'no visit of one workspace is written against another workspace\'s number');
  const page = await t.read('numbers');
  assert.equal(page.extra.pools.every((p) => !('dni_key_hash' in p)), true);
});

test('pool snippet: visits are rate limited per address, and the limit answers the same way for every key', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('limit');
  const pid = await pool(t, 'Limited');
  await numberIn(t, '+15025550161', pid);
  const { key } = await makeKey(t, pid);
  // 130 visits span at most two one-minute windows (at most 120 allowed), so at least 10 are refused whatever the clock does.
  const codes = [];
  for (let i = 0; i < 130; i += 1) codes.push((await visit(key, { visitor: `visitor-${String(i).padStart(4, '0')}` }, '203.0.113.9')).statusCode);
  assert.ok(codes.filter((c) => c === 429).length >= 10, 'an address that keeps visiting is refused');
  assert.equal(codes[codes.length - 1], 429, 'the last visit is refused');
  const other = await visit(key, { visitor: 'visitor-9999' }, '203.0.113.10');
  assert.equal(other.statusCode, 200, 'another address is not held up');
});

test('pool snippet: the page shows the key controls and the snippet once, escaped', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('page');
  const pid = await pool(t, 'Shown');
  await numberIn(t, '+15025550171', pid);
  const created = await t.b.post(`/crm/phone?project=${t.projectId}&tab=numbers`, { action: 'create-dni-key', pool_id: pid });
  assert.equal(created.statusCode, 200, created.body.slice(0, 200));
  assert.match(created.body, /Copy this once|Snippet \(shown once\)/);
  assert.match(created.body, /&lt;script src=/, 'the snippet is shown as text, not run');
  const again = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.includes('&lt;script src='), false, 'the snippet is not shown again on a later visit');
  assert.match(again.body, /Replace website snippet key/);
});

// ---------------- hardening (review of PR #463) ----------------
async function countRateRows() { return Number((await q('SELECT COUNT(*) AS n FROM security_rate_limits'))[0].n); }
async function visitRows(workspaceId) { return Number((await q('SELECT COUNT(*) AS n FROM crm_number_visits WHERE workspace_id=?', [workspaceId]))[0].n); }

test('visits: the same visitor, number and page inside 30 minutes is written once; another page is written again', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('dedupe');
  const pid = await pool(t, 'Dedupe');
  await numberIn(t, '+15025550181', pid);
  const { key } = await makeKey(t, pid);
  const a = await visit(key, { visitor: 'visitor-dd01', page: '/roof' });
  const b = await visit(key, { visitor: 'visitor-dd01', page: '/roof' });
  assert.equal(a.json().number.e164, b.json().number.e164, 'the answer is the same both times');
  assert.equal(await visitRows(t.workspaceId), 1, 'the repeat inside 30 minutes is not written');
  await visit(key, { visitor: 'visitor-dd01', page: '/gutters' });
  assert.equal(await visitRows(t.workspaceId), 2, 'a different page is written');
});

test('visits: a pool stops writing rows past its daily cap but still answers with a number', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('cap');
  const pid = await pool(t, 'Capped');
  await numberIn(t, '+15025550191', pid);
  const { key } = await makeKey(t, pid);
  const cap = DNI.DAILY_ROW_CAP;
  const nid = Number((await q('SELECT id FROM crm_phone_numbers WHERE workspace_id=? AND pool_id=? LIMIT 1', [t.workspaceId, pid]))[0].id);
  const tuples = [];
  for (let i = 0; i < cap; i += 1) tuples.push(`(${t.workspaceId}, ${t.projectId}, ${pid}, ${nid}, '${sha(`fill-${i}`)}', '', '', '')`);
  for (let i = 0; i < tuples.length; i += 1000) {
    await q(`INSERT INTO crm_number_visits (workspace_id, project_id, pool_id, number_id, visitor_hash, keyword, source, page) VALUES ${tuples.slice(i, i + 1000).join(',')}`);
  }
  assert.equal(await visitRows(t.workspaceId), cap);
  const res = await visit(key, { visitor: 'visitor-cap1' });
  assert.match(res.json().number.e164, /^\+1502555019\d$/, 'still answered');
  assert.equal(await visitRows(t.workspaceId), cap, 'nothing written past the cap');
});

test('visits: a known key has a per-key hourly budget; past it the answer is the same as for no number', async (ctx) => {
  config.crm.phoneDni = true;
  const t = await tenant('keylimit');
  const pid = await pool(t, 'Budget');
  await numberIn(t, '+15025550201', pid);
  const { key } = await makeKey(t, pid);
  // All 3,001 requests must hit the same hourly bucket, including near the top of an hour.
  let now = Date.now();
  ctx.mock.method(Date, 'now', () => now);
  let first = null; let last = null;
  for (let i = 0; i < DNI.KEY_LIMIT_PER_HOUR + 1; i += 1) {
    const r = await DNI.visit(key, { visitor: `visitor-${String(i).padStart(6, '0')}` });
    if (i === 0) first = r;
    if (i === DNI.KEY_LIMIT_PER_HOUR - 1) assert.ok(r.body.number, 'last allowed visit still gets a number');
    last = r;
  }
  assert.ok(first.body.number, 'the first visit gets a number');
  assert.deepEqual(last, { status: 200, body: { number: null } }, 'past the budget: 200 and the same null answer, never a 429');
  now += 3600000;
  assert.ok((await DNI.visit(key, { visitor: 'visitor-next-hour' })).body.number, 'the budget resets next hour');
});

test('visits: an attacker on unknown keys writes no per-key rate row and cannot use up a real key', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('attack');
  const pid = await pool(t, 'Real');
  await numberIn(t, '+15025550211', pid);
  const { key } = await makeKey(t, pid);
  const before = await countRateRows();
  for (let i = 0; i < 40; i += 1) {
    const r = await visit('f'.repeat(32), { visitor: 'visitor-0001' }, `192.0.2.${i + 10}`);
    assert.equal(r.body, '{"number":null}');
  }
  assert.equal(await countRateRows() - before, 40, 'one address row per request, and no key row');
  const real = await visit(key, { visitor: 'visitor-real1' }, '192.0.2.200');
  assert.ok(real.json().number, 'the real key still answers');
});

test('visits: a body over the size limit is refused', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('big');
  const pid = await pool(t, 'Big');
  const { key } = await makeKey(t, pid);
  const big = JSON.stringify({ visitor: 'visitor-big1', keyword: 'x'.repeat(5000) });
  const r = await visit(key, big);
  assert.equal(r.statusCode, 413, 'an oversize body is not read');
});

test('retention: rows older than 90 days are purged for every workspace; recent rows stay; the purge runs once an hour', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('purge');
  const other = await tenant('purge-other');
  const pa = await pool(t, 'Old');
  const pb = await pool(other, 'Old too');
  const na = await numberIn(t, '+15025550221', pa);
  const nb = await numberIn(other, '+15025550231', pb);
  const ins = (ws, pj, pl, num, days) => q('INSERT INTO crm_number_visits (workspace_id, project_id, pool_id, number_id, visitor_hash, keyword, source, page, created_at) VALUES (?,?,?,?,?,?,?,?, NOW(3) - INTERVAL ? DAY)', [ws, pj, pl, num, sha(`p${days}-${pl}`), '', '', '', days]);
  await ins(t.workspaceId, t.projectId, pa, na, 100);
  await ins(t.workspaceId, t.projectId, pa, na, 10);
  await ins(other.workspaceId, other.projectId, pb, nb, 100);
  const removed = await DNI.purgeOldVisits();
  assert.equal(removed, 2, 'both old rows went, one per workspace');
  assert.equal(await visitRows(t.workspaceId), 1, 'the 10-day row stays');
  assert.equal(await visitRows(other.workspaceId), 0);
  assert.equal(await DNI.purgeOldVisits(), 0, 'a second run within the hour does nothing');
});

test('retention: the purge does nothing with the flag off', async () => {
  config.crm.phoneDni = false;
  assert.equal(await DNI.purgeOldVisits(), 0);
});

test('disable: the owner clears the key; the snippet then gets no number; a member and another workspace cannot', async () => {
  config.crm.phoneDni = true;
  const t = await tenant('disable');
  const their = await tenant('disable-theirs');
  const pid = await pool(t, 'Off');
  await numberIn(t, '+15025550241', pid);
  const { key } = await makeKey(t, pid);
  assert.ok((await visit(key, { visitor: 'visitor-off1' })).json().number, 'works before');
  const staff = await addMember(t);
  assert.equal((await staff.act({ action: 'disable-dni-key', pool_id: pid })).statusCode, 403, 'a member cannot disable');
  assert.equal((await their.act({ action: 'disable-dni-key', pool_id: pid })).statusCode, 404, 'another workspace cannot');
  assert.ok((await visit(key, { visitor: 'visitor-off2' })).json().number, 'still works after the refusals');
  await t.must({ action: 'disable-dni-key', pool_id: pid });
  const [row] = await q('SELECT dni_key_hash FROM crm_number_pools WHERE id=?', [pid]);
  assert.equal(row.dni_key_hash, null, 'the hash is cleared');
  assert.equal((await visit(key, { visitor: 'visitor-off3' })).body, '{"number":null}', 'a disabled pool answers with no number');
  assert.equal((await t.read('numbers')).extra.pools[0].has_snippet, false);
});

test('api key: a write key cannot save rates, create a snippet key or disable one', async () => {
  config.crm.phoneBilling = true;
  config.crm.phoneDni = true;
  const t = await tenant('apikey');
  const pid = await pool(t, 'Keyed');
  await numberIn(t, '+15025550251', pid);
  const { key } = await makeKey(t, pid);
  const full = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'full', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const H = { authorization: `Bearer ${full.raw}` };
  const post = (payload) => app.inject({ method: 'POST', url: `/crm/phone?format=json&project=${t.projectId}`, headers: H, payload });
  const rates = await post({ action: 'save-phone-rates', sms_segment_rate: '0.5' });
  assert.notEqual(rates.statusCode, 200, 'rates refused for an API key');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_phone_rates WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
  assert.notEqual((await post({ action: 'create-dni-key', pool_id: pid })).statusCode, 200, 'no key created by an API key');
  assert.notEqual((await post({ action: 'disable-dni-key', pool_id: pid })).statusCode, 200, 'no key disabled by an API key');
  assert.ok((await visit(key, { visitor: 'visitor-api1' })).json().number, 'the snippet key is untouched');
});

test('billing: the CSV and the figures never include another project of the same workspace', async () => {
  config.crm.phoneBilling = true;
  const t = await tenant('sisteriso');
  const sister = await secondProject(t, 'Isolated sister');
  await text(sister, { segments: 5, destination: '+15025550999' });
  await text(t, { segments: 1, destination: '+15025550888' });
  const csv = await t.b.get(`/crm/phone?format=csv&table=1&tab=usage&project=${t.projectId}`);
  assert.equal(csv.statusCode, 200);
  assert.ok(csv.body.includes('+15025550888'), 'own row is in the export');
  assert.equal(csv.body.includes('+15025550999'), false, 'the sister project row is not');
  const u = (await t.read('usage')).extra.usage;
  assert.equal(u.totals.segments, 1, 'the sister segments are not counted');
});
