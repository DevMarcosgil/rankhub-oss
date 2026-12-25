// test/realty-field-listing.test.js — Property Management RF7 (spec "Tests", realty-field-listing): offsets date the punch
// list from anchor_on; seller approve/decline; feedback roll-up; asset out/in history; no code column exists. Plus the
// seller's showing card (route 22) and the three pages (routes 13-15). Every name, address, email and phone number is a
// fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { hashToken } from '../src/util/token-hash.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const pm = await import('../src/pm/properties.js');
const lp = await import('../src/pm/listing-prep.js');
const sh = await import('../src/pm/showings.js');
const ka = await import('../src/pm/assets.js');
const field = await import('../src/field/store.js');
const seeds = await import('../src/pm/seeds.js');
const cal = await import('../src/crm/calendar.js');
const sc = await import('../src/pm/seller-card.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-listing@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Listings', `listings-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A member login with its own field role; scope() is a fresh object per call.
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`, ...extra });
const anon = () => createBrowser(app);
// A listing: one property with Sam Seller in the seller role.
async function listingHouse(t, name = 'Sample Listing') {
  const p = await pm.createProperty(t.scope, { name, address_line1: '9 Sample Rd', city: 'Richmond', state: 'KY' });
  const seller = await contact(t, `Sam Seller ${name.split(' ').pop()}`);
  await pm.addContactRole(t.scope, { property_id: p.id, contact_id: seller.id, role: 'seller' });
  return { p, seller };
}

test('RF7 vocabulary and date rules: dispositions, offsets count back from the anchor, showing and asset words, the move rules', () => {
  assert.deepEqual(lp.DISPOSITIONS, ['fix', 'disclose', 'price_in']);
  assert.equal(lp.dispositionOf(''), null);
  assert.equal(lp.dispositionOf('Price in'), 'price_in');
  assert.equal(lp.dispositionOf('price-in'), 'price_in');
  assert.throws(() => lp.dispositionOf('ignore'), /Disposition must be one of: fix, disclose, price in/);
  assert.equal(lp.dueOnFrom('2026-12-01', 56), '2026-10-06');
  assert.equal(lp.dueOnFrom('2026-12-01', 0), '2026-12-01');
  assert.equal(lp.dueOnFrom('2026-12-01', -3), '2026-12-04');
  assert.equal(lp.dueOnFrom('2026-03-10', 14), '2026-02-24');
  assert.equal(lp.dueOnFrom(null, 7), null);
  assert.equal(lp.dueOnFrom('2026-12-01', null), null);
  assert.equal(lp.dueState({ due_on: '2026-10-01', done: 0 }, '2026-10-12'), 'overdue');
  assert.equal(lp.dueState({ due_on: '2026-10-19', done: 0 }, '2026-10-12'), 'due_soon');
  assert.equal(lp.dueState({ due_on: '2026-10-20', done: 0 }, '2026-10-12'), 'later');
  assert.equal(lp.dueState({ due_on: '2026-10-01', done: 1 }, '2026-10-12'), 'done');
  assert.equal(lp.dueState({ due_on: null, done: 0 }, '2026-10-12'), 'undated');
  assert.deepEqual(sh.SHOWING_KINDS, ['showing', 'open_house']);
  assert.deepEqual(sh.SHOWING_STATUSES, ['requested', 'approved', 'declined', 'done', 'canceled']);
  assert.equal(sh.kindOf(''), 'showing');
  assert.throws(() => sh.kindOf('tour'), /Kind must be showing or open house/);
  assert.equal(sh.ratingOf(''), null);
  assert.equal(sh.ratingOf('4'), 4);
  assert.throws(() => sh.ratingOf('6'), /Rating must be a whole number from 1 to 5/);
  assert.equal(sh.priceViewOf('HIGH'), 'high');
  assert.throws(() => sh.priceViewOf('cheap'), /Price view must be one of: low, fair, high/);
  assert.deepEqual(sh.rollup([{ rating: 4, price_view: 'high' }, { rating: 5, price_view: 'fair' }, { rating: null, price_view: 'high' }]), { count: 3, rated: 2, avg_rating: '4.5', price: { low: 0, fair: 1, high: 2 } });
  assert.deepEqual(sh.rollup([]), { count: 0, rated: 0, avg_rating: null, price: { low: 0, fair: 0, high: 0 } });
  assert.deepEqual(ka.ASSET_KINDS, ['key', 'sign', 'rider', 'lockbox', 'keypad', 'remote']);
  assert.equal(ka.assetKindOf('Lockbox'), 'lockbox');
  assert.throws(() => ka.assetKindOf('code'), /Kind must be one of/);
  assert.equal(ka.nextStatus('in', 'out'), 'out');
  assert.equal(ka.nextStatus('out', 'out'), 'out', 'handed on to the next holder');
  assert.equal(ka.nextStatus('out', 'in'), 'in');
  assert.equal(ka.nextStatus('lost', 'found'), 'in');
  assert.equal(ka.nextStatus('in', 'retired'), 'retired');
  assert.throws(() => ka.nextStatus('lost', 'out'), (e) => e.statusCode === 409 && /lost; mark it found first/.test(e.message));
  assert.throws(() => ka.nextStatus('retired', 'in'), /retired/);
  assert.throws(() => ka.nextStatus('in', 'in'), /already in the office/);
  assert.throws(() => ka.nextStatus('in', 'teleport'), (e) => e.statusCode === 400);
});

test('no code column exists: keys, signs and lockboxes record who holds what and when, never a code (spec decision 9)', async () => {
  const cols = (await q(`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE()
    AND table_name IN ('rf_assets', 'rf_asset_moves', 'rf_showings', 'rf_showing_feedback')`)).map((r) => `${r.t}.${r.c}`);
  assert.ok(cols.includes('rf_assets.serial') && cols.includes('rf_asset_moves.to_text') && cols.includes('rf_showings.agent_name'), cols.join(' '));
  for (const c of cols) assert.doesNotMatch(c.split('.')[1], /code|combination|passcode|password|secret|(^|_)pin(_|$)/i, c);
  for (const f of ['221_realty_listing_prep.sql', '222_realty_showings.sql', '223_realty_assets.sql']) {
    const sql = fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8').replace(/^\s*--.*$/gm, '');
    assert.doesNotMatch(sql, /\b\w*code\w*\s+(VARCHAR|CHAR|INT|TEXT)/i, `${f}: no code column`);
  }
  assert.ok(crypto.randomUUID && anon && member && listingHouse && one, 'fixtures used by later tasks');
});

const dueList = async (jobId) => (await q('SELECT i.text, i.due_on FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.job_id=? ORDER BY c.id, i.position', [jobId])).map((r) => [r.text, field.fmtDate(r.due_on)]);

test('offsets date the punch list from anchor_on: listing prep with a list date dates each templated step; a new date re-dates; a step added on the job stays undated; clearing the date clears them (spec realty-field-listing, review focus 4)', async () => {
  const t = await tenant();
  const { p, seller } = await listingHouse(t);
  await field.createTemplate(t.scope, { name: 'Listing prep', items: [
    { text: 'Walk the home with the seller', offset_days: 56 }, { text: 'Photography booked', offset_days: 7 },
    { text: 'Go live', offset_days: 0 }, { text: 'Send the first showing report', offset_days: -3 }, { text: 'Order flyers' },
  ] });
  const started = await lp.startListingPrep(t.scope, { property_id: p.id, list_on: '2026-12-01' });
  const job = await one('SELECT type, contact_id, property_id, anchor_on FROM field_jobs WHERE id=?', [started.id]);
  assert.deepEqual([job.type, Number(job.contact_id), Number(job.property_id), field.fmtDate(job.anchor_on)], ['Listing prep', seller.id, p.id, '2026-12-01'], 'the seller is the customer');
  assert.ok(started.checklist_id, 'the Listing prep template was copied onto the job');
  assert.deepEqual(await dueList(started.id), [['Walk the home with the seller', '2026-10-06'], ['Photography booked', '2026-11-24'], ['Go live', '2026-12-01'], ['Send the first showing report', '2026-12-04'], ['Order flyers', null]]);
  await lp.setListDate(t.scope, { job_id: started.id, list_on: '2026-12-15' });
  assert.deepEqual(await dueList(started.id), [['Walk the home with the seller', '2026-10-20'], ['Photography booked', '2026-12-08'], ['Go live', '2026-12-15'], ['Send the first showing report', '2026-12-18'], ['Order flyers', null]]);
  // A step typed on the job carries no offset, so it stays undated; the copied steps keep their own offsets.
  await field.addChecklistItem(t.scope, { checklist_id: started.checklist_id, text: 'Stage the living room' });
  await lp.setListDate(t.scope, { job_id: started.id, list_on: '2027-01-05' });
  assert.deepEqual(await dueList(started.id), [['Walk the home with the seller', '2026-11-10'], ['Photography booked', '2026-12-29'], ['Go live', '2027-01-05'], ['Send the first showing report', '2027-01-08'], ['Order flyers', null], ['Stage the living room', null]]);
  await lp.setListDate(t.scope, { job_id: started.id, list_on: '' });
  assert.ok((await dueList(started.id)).every(([, d]) => d === null), 'no list date, no due dates');
  assert.equal((await one('SELECT anchor_on FROM field_jobs WHERE id=?', [started.id])).anchor_on, null);
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='listing' ORDER BY id", [started.id])).map((r) => r.said);
  assert.ok(log.some((s) => /List date set to 2026-12-01/.test(s)), log.join(' | '));
  assert.ok(log.some((s) => /List date cleared/.test(s)));
  // A checklist added later to a job that already has a date is dated at once.
  await lp.setListDate(t.scope, { job_id: started.id, list_on: '2026-12-01' });
  const tpl2 = await field.createTemplate(t.scope, { name: 'Open-house kit plus', items: [{ text: 'Flyers printed', offset_days: 2 }] });
  const second = await field.addChecklistToJob(t.scope, { job_id: started.id, template_id: tpl2.id });
  assert.equal(field.fmtDate((await one('SELECT due_on FROM field_checklist_items WHERE checklist_id=?', [second.id])).due_on), '2026-11-29');
  await assert.rejects(lp.startListingPrep(t.scope, { property_id: p.id, list_on: '' }), /Type the target list date/);
  const plain = await field.createJobTx(t.scope, { customer_name: 'Walk In', type: 'Repair' });
  await assert.rejects(lp.setListDate(t.scope, { job_id: plain.id, list_on: '2026-12-01' }), (e) => e.statusCode === 409 && /not on a property/.test(e.message));
});

test('editing the Listing prep template leaves punch lists already on jobs dated from their own copies: a deleted first row, a changed offset and a new list date (review finding: template edit wiped job dates)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const tpl = await field.createTemplate(t.scope, { name: 'Listing prep', items: [
    { text: 'Walk the home with the seller', offset_days: 56 }, { text: 'Declutter', offset_days: 28 },
    { text: 'Photography booked', offset_days: 7 }, { text: 'Go live', offset_days: 0 },
  ] });
  const s = await lp.startListingPrep(t.scope, { property_id: p.id, list_on: '2026-12-01' });
  assert.deepEqual(await dueList(s.id), [['Walk the home with the seller', '2026-10-06'], ['Declutter', '2026-11-03'], ['Photography booked', '2026-11-24'], ['Go live', '2026-12-01']]);
  // Staff delete the first row and change an offset; every later row moves up one position.
  await field.updateTemplate(t.scope, { template_id: tpl.id, name: 'Listing prep', items: [
    { text: 'Declutter', offset_days: 28 }, { text: 'Photography booked', offset_days: 14 }, { text: 'Go live', offset_days: 0 },
  ] });
  await lp.setListDate(t.scope, { job_id: s.id, list_on: '2026-12-15' });
  assert.deepEqual(await dueList(s.id), [['Walk the home with the seller', '2026-10-20'], ['Declutter', '2026-11-17'], ['Photography booked', '2026-12-08'], ['Go live', '2026-12-15']], 'the job keeps the offsets it was copied with');
  // Reordering the job's own list keeps each step's date.
  const items = (await q('SELECT id FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [s.checklist_id])).map((r) => r.id);
  await q('UPDATE field_checklist_items SET position=CASE id WHEN ? THEN 2 WHEN ? THEN 1 ELSE position END WHERE checklist_id=?', [items[0], items[1], s.checklist_id]);
  await lp.setListDate(t.scope, { job_id: s.id, list_on: '2026-12-01' });
  assert.deepEqual(await dueList(s.id), [['Declutter', '2026-11-03'], ['Walk the home with the seller', '2026-10-06'], ['Photography booked', '2026-11-24'], ['Go live', '2026-12-01']]);
  // A new job copies the edited template.
  const { p: p2 } = await listingHouse(t, 'Second House');
  const s2 = await lp.startListingPrep(t.scope, { property_id: p2.id, list_on: '2026-12-01' });
  assert.deepEqual(await dueList(s2.id), [['Declutter', '2026-11-03'], ['Photography booked', '2026-11-17'], ['Go live', '2026-12-01']]);
});

test('template days-before: editor rows save offsets by row (a blank row drops its offset); a bad offset is a 400 naming the item; the Listing prep starter is dated (8, 4, 2 and 1 weeks) and the other starters are not', async () => {
  const t = await tenant();
  const offs = async (id) => (await q('SELECT text, offset_days FROM field_checklist_template_items WHERE template_id=? ORDER BY position', [id])).map((r) => [r.text, r.offset_days == null ? null : Number(r.offset_days)]);
  const tpl = await field.createTemplate(t.scope, { name: 'Prep A', item_text: ['First', '', 'Third'], item_offset: ['14', '30', '-2'], item_stage: ['', '', ''] });
  assert.deepEqual(await offs(tpl.id), [['First', 14], ['Third', -2]]);
  await field.updateTemplate(t.scope, { template_id: tpl.id, name: 'Prep A', item_text: ['First', 'Second'], item_offset: ['', '3'], item_stage: ['', ''] });
  assert.deepEqual(await offs(tpl.id), [['First', null], ['Second', 3]]);
  await assert.rejects(field.updateTemplate(t.scope, { template_id: tpl.id, name: 'Prep A', item_text: ['First'], item_offset: ['two weeks'], item_stage: [''] }), /Item 1 days before must be a whole number of days from -365 to 365/);
  await assert.rejects(field.createTemplate(t.scope, { name: 'Prep B', items: [{ text: 'Too far', offset_days: 400 }] }), /Item 1 days before/);
  assert.equal(field.offsetOf(''), null);
  assert.equal(field.offsetOf(' 7 '), 7);
  assert.match(fs.readFileSync(new URL('../views/tools/field-checklists.ejs', import.meta.url), 'utf8'), /name="item_offset"/, 'the editor has a Days before input on every row');
  const starter = seeds.PM_STARTER_TEMPLATES.find((s) => s.name === 'Listing prep');
  assert.ok(starter.items.every(([, , off]) => [56, 28, 14, 7].includes(off)), 'every Listing prep step is dated');
  await seeds.seedPropertyManagement(t.scope);
  const seeded = await one("SELECT id FROM field_checklist_templates WHERE project_id=? AND name='Listing prep'", [t.projectId]);
  assert.deepEqual((await offs(seeded.id)).map(([, o]) => o), starter.items.map(([, , o]) => o));
  const movein = await one("SELECT id FROM field_checklist_templates WHERE project_id=? AND name='Move-in inspection'", [t.projectId]);
  assert.ok((await offs(movein.id)).every(([, o]) => o === null), 'the inspection starters stay undated');
});

test('pre-listing findings: fix, disclose or price in on a step, rolled up by disposition; a bad value is 400; done follows the checklist rule; another project cannot reach the item', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  await field.createTemplate(t.scope, { name: 'Listing prep', items: [{ text: 'Roof flashing loose', offset_days: 28 }, { text: 'Water heater near the end of its life', offset_days: 28 }, { text: 'Hairline crack in the drive', offset_days: 14 }] });
  const s = await lp.startListingPrep(t.scope, { property_id: p.id, list_on: '2026-12-01' });
  const ids = (await lp.punchList(t.scope, s.id)).items.map((i) => i.id);
  assert.equal(ids.length, 3);
  await lp.setDisposition(t.scope, { item_id: ids[0], disposition: 'fix' });
  await lp.setDisposition(t.scope, { item_id: ids[1], disposition: 'Price in' });
  await lp.setDisposition(t.scope, { item_id: ids[2], disposition: 'disclose' });
  await assert.rejects(lp.setDisposition(t.scope, { item_id: ids[2], disposition: 'ignore' }), /Disposition must be one of/);
  let list = await lp.punchList(t.scope, s.id);
  assert.deepEqual(Object.fromEntries(Object.entries(list.findings).map(([k, v]) => [k, v.map((i) => i.text)])), { fix: ['Roof flashing loose'], disclose: ['Hairline crack in the drive'], price_in: ['Water heater near the end of its life'] });
  assert.deepEqual(list.items.map((i) => i.due_on), ['2026-11-03', '2026-11-03', '2026-11-17']);
  await lp.setDisposition(t.scope, { item_id: ids[2], disposition: '' });
  list = await lp.punchList(t.scope, s.id);
  assert.deepEqual(list.findings.disclose, []);
  await lp.setPrepItemDone(t.scope, { item_id: ids[0], done: '1' });
  assert.equal((await lp.punchList(t.scope, s.id)).items.find((i) => i.id === ids[0]).state, 'done');
  assert.deepEqual((await lp.listPrepJobs(t.scope)).map((j) => [j.property_name, j.list_on, j.total, j.done]), [['Sample Listing', '2026-12-01', 3, 1]]);
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='listing' ORDER BY id", [s.id])).map((r) => r.said);
  assert.ok(said.includes('Fix: Listing prep > Roof flashing loose'), said.join(' | '));
  const other = await tenant('other-listing@example.com');
  await assert.rejects(lp.setDisposition(other.scope, { item_id: ids[1], disposition: 'fix' }), (e) => e.statusCode === 404);
  await assert.rejects(lp.punchList(other.scope, s.id), (e) => e.statusCode === 404);
  // A role limited to listed properties, with none listed, reaches neither the job nor its items.
  const limited = await member(t, 'limited@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'properties.assigned_only']);
  await assert.rejects(lp.setDisposition(limited.scope(), { item_id: ids[1], disposition: 'fix' }), (e) => e.statusCode === 404);
  assert.deepEqual(await lp.listPrepJobs(limited.scope()), []);
});

// An all-week UTC calendar (the r11-crm.bugs fixture shape) and slot times days ahead on the hour.
const WEEK = Array.from({ length: 7 }, (_, d) => ({ day: d, start: 0, end: 1440 }));
const calendarOf = (t) => cal.createCalendar(t.scope, { name: 'Showings', timezone: 'UTC', availability: JSON.stringify(WEEK), lead_minutes: 60, duration_minutes: 30 });
const at = (days, hour) => { const d = new Date(Date.now() + days * 86400000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0)).toISOString(); };
const book = (t, p, c, extra = {}) => sh.requestShowing(t.scope, { property_id: p.id, calendar_id: c.id, start_at: at(3, 15), agent_name: 'Avery Agent', request_key: crypto.randomUUID(), ...extra });
// A showing whose time has passed: the appointment (the source of truth) and the copy both move two hours back.
const backdate = async (id) => {
  const start = Date.now() - 2 * 3600000; const end = start + 30 * 60000;
  await q('UPDATE crm_appointments ap JOIN rf_showings s ON s.appointment_id=ap.id SET ap.start_ms=?, ap.end_ms=?, ap.reserved_start_ms=?, ap.reserved_end_ms=? WHERE s.id=?', [start, end, start, end, id]);
  await q('UPDATE rf_showings SET starts_at=?, ends_at=? WHERE id=?', [new Date(start), new Date(end), id]);
};
const apptStatus = async (showingId) => (await one('SELECT a.status FROM rf_showings s JOIN crm_appointments a ON a.id=s.appointment_id WHERE s.id=?', [showingId])).status;

test('showings: a booking on the calendar makes one requested showing on the seller (or the picked agent); a replayed booking key is the same showing; a taken time is 409; an open house books the same way (review focus 1)', async () => {
  const t = await tenant();
  const { p, seller } = await listingHouse(t);
  const c = await calendarOf(t);
  const key = crypto.randomUUID();
  const a = await sh.requestShowing(t.scope, { property_id: p.id, calendar_id: c.id, start_at: at(3, 15), agent_name: 'Avery Agent', request_key: key });
  const again = await sh.requestShowing(t.scope, { property_id: p.id, calendar_id: c.id, start_at: at(3, 15), agent_name: 'Avery Agent', request_key: key });
  assert.deepEqual([again.id, again.replay, a.replay], [a.id, true, false]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rf_showings')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments')).n), 1);
  const row = await one('SELECT s.*, ap.contact_id AS appt_contact, ap.title FROM rf_showings s JOIN crm_appointments ap ON ap.id=s.appointment_id WHERE s.id=?', [a.id]);
  assert.deepEqual([row.status, row.kind, row.agent_name, Number(row.appt_contact), Number(row.property_id), row.title], ['requested', 'showing', 'Avery Agent', seller.id, p.id, 'Showing: Sample Listing']);
  assert.equal(new Date(row.starts_at).toISOString(), at(3, 15));
  await assert.rejects(book(t, p, c), (e) => e.statusCode === 409 && /no longer available/.test(e.message), 'the calendar holds the slot');
  const agent = await contact(t, 'Riley Realtor');
  const b = await book(t, p, c, { start_at: at(3, 17), agent_name: '', agent_contact_id: agent.id });
  const rb = await one('SELECT s.agent_name, s.agent_contact_id, ap.contact_id FROM rf_showings s JOIN crm_appointments ap ON ap.id=s.appointment_id WHERE s.id=?', [b.id]);
  assert.deepEqual([rb.agent_name, Number(rb.agent_contact_id), Number(rb.contact_id)], ['Riley Realtor', agent.id, agent.id]);
  const oh = await book(t, p, c, { kind: 'open_house', agent_name: '', start_at: at(4, 14), duration_minutes: '120' });
  const ro = await one('SELECT kind, status, TIMESTAMPDIFF(MINUTE, starts_at, ends_at) AS m FROM rf_showings WHERE id=?', [oh.id]);
  assert.deepEqual([ro.kind, ro.status, Number(ro.m)], ['open_house', 'requested', 120]);
  await assert.rejects(book(t, p, c, { start_at: at(5, 15), agent_name: '' }), /buyer's agent/);
  const bare = await pm.createProperty(t.scope, { name: 'No Seller House' });
  await assert.rejects(book(t, bare, c, { start_at: at(5, 15) }), /Add the seller/);
  const local = await book(t, p, c, { start_at: '', date: at(6, 10).slice(0, 10), time: '10:00' });
  assert.equal(new Date((await one('SELECT starts_at FROM rf_showings WHERE id=?', [local.id])).starts_at).toISOString(), at(6, 10), 'a date and time are read in the calendar time zone');
  const said = (await q("SELECT said FROM field_log WHERE kind='listing' ORDER BY id")).map((r) => r.said);
  assert.ok(said.some((s) => /^Showing requested at "Sample Listing"/.test(s)), said.join(' | '));
  assert.ok(said.every((s) => !/@|555/.test(s)), 'no contact details in the Job Log');
});

test('the seller\'s answer recorded by staff: approve; decline cancels the appointment and frees the time; answering twice or after the time is 409; done needs an approved showing; cancel frees the time (review focus 2)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const c = await calendarOf(t);
  const a = await book(t, p, c);
  await assert.rejects(sh.decideShowing(t.scope, { showing_id: a.id, decision: 'maybe' }), /approve or decline/);
  assert.equal((await sh.decideShowing(t.scope, { showing_id: a.id, decision: 'approve' })).status, 'approved');
  await assert.rejects(sh.decideShowing(t.scope, { showing_id: a.id, decision: 'decline' }), (e) => e.statusCode === 409 && /already answered/.test(e.message));
  const b = await book(t, p, c, { start_at: at(3, 17) });
  await sh.decideShowing(t.scope, { showing_id: b.id, decision: 'decline', note: 'Family visiting that day' });
  const rb = await one('SELECT status, seller_note, seller_decided_at FROM rf_showings WHERE id=?', [b.id]);
  assert.deepEqual([rb.status, rb.seller_note, !!rb.seller_decided_at], ['declined', 'Family visiting that day', true]);
  assert.equal(await apptStatus(b.id), 'cancelled', 'a decline releases the slot');
  await book(t, p, c, { start_at: at(3, 17) }); // the freed time books again
  const d = await book(t, p, c, { start_at: at(3, 19) });
  await backdate(d.id);
  await assert.rejects(sh.decideShowing(t.scope, { showing_id: d.id, decision: 'approve' }), (e) => e.statusCode === 409 && /time has passed/.test(e.message));
  await assert.rejects(sh.setShowingStatus(t.scope, { showing_id: d.id, status: 'done' }), /Only an approved showing/);
  assert.equal((await sh.setShowingStatus(t.scope, { showing_id: a.id, status: 'done' })).status, 'done');
  assert.equal(await apptStatus(a.id), 'showed');
  const e = await book(t, p, c, { start_at: at(3, 21) });
  await sh.setShowingStatus(t.scope, { showing_id: e.id, status: 'canceled' });
  assert.equal(await apptStatus(e.id), 'cancelled');
  await assert.rejects(sh.setShowingStatus(t.scope, { showing_id: e.id, status: 'canceled' }), /already closed/);
  await assert.rejects(sh.setShowingStatus(t.scope, { showing_id: e.id, status: 'paused' }), /done or canceled/);
  const said = (await q("SELECT said FROM field_log WHERE kind='listing' ORDER BY id")).map((r) => r.said);
  assert.ok(said.some((s) => /^Seller approved the showing at "Sample Listing" on \d{4}-\d{2}-\d{2} \(recorded by staff\)$/.test(s)), said.join(' | '));
  assert.ok(!said.some((s) => /Family visiting/.test(s)), 'the seller note stays off the Job Log');
  const acts = (await q("SELECT action FROM crm_activity WHERE action LIKE 'pm.showing.%' ORDER BY id")).map((r) => r.action);
  assert.ok(acts.includes('pm.showing.approved') && acts.includes('pm.showing.declined'));
});

test('Job Log lines date an evening showing on the calendar\'s own day, not the UTC day (review finding: a 20:30 EDT showing was logged a day late)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const ny = await cal.createCalendar(t.scope, { name: 'Evening showings', timezone: 'America/New_York', availability: JSON.stringify(WEEK), lead_minutes: 60, duration_minutes: 30 });
  const day = at(5, 12).slice(0, 10);
  const next = at(6, 12).slice(0, 10);
  const a = await sh.requestShowing(t.scope, { property_id: p.id, calendar_id: ny.id, date: day, time: '20:30', agent_name: 'Avery Agent', request_key: crypto.randomUUID() });
  const row = await one('SELECT starts_at FROM rf_showings WHERE id=?', [a.id]);
  assert.equal(new Date(row.starts_at).toISOString().slice(0, 10), next, 'the instant is the next UTC day');
  await sh.decideShowing(t.scope, { showing_id: a.id, decision: 'approve' });
  await sh.addFeedback(t.scope, { showing_id: a.id, rating: '4' });
  await sh.setShowingStatus(t.scope, { showing_id: a.id, status: 'done' });
  const said = (await q("SELECT said FROM field_log WHERE kind='listing' ORDER BY id")).map((r) => r.said);
  assert.equal(said.length, 4, said.join(' | '));
  assert.ok(said.every((s) => s.includes(` on ${day}`) && !s.includes(next)), said.join(' | '));
});

test('a showing follows its calendar appointment: a reschedule moves the time on the list, the card and the answer; a calendar cancel shows it canceled and it can no longer be approved (review finding: stale showing copy)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const c = await calendarOf(t);
  const a = await book(t, p, c);
  const apptA = Number((await one('SELECT appointment_id FROM rf_showings WHERE id=?', [a.id])).appointment_id);
  await cal.rescheduleAppointment(t.scope, { appointment_id: apptA, start_at: at(6, 15), expected_start_at: at(3, 15) });
  const listed = (await sh.listShowings(t.scope, { property_id: p.id, when: 'all' })).find((s) => s.id === a.id);
  assert.equal(listed.starts_at, at(6, 15), 'the list shows the moved time');
  const link = await sc.createSellerLink(t.scope, { property_id: p.id });
  const view = await sc.sellerView(await sc.readSellerLink(link.token));
  assert.equal(view.upcoming.find((s) => s.id === a.id).when, cal.localLabel(at(6, 15), 'UTC'), 'the card shows the moved time');
  // The copy says the first time has passed; the appointment says it is days away, and the answer goes by the appointment.
  await q('UPDATE rf_showings SET starts_at=NOW(3) - INTERVAL 2 HOUR, ends_at=NOW(3) - INTERVAL 90 MINUTE WHERE id=?', [a.id]);
  assert.equal((await sh.decideShowing(t.scope, { showing_id: a.id, decision: 'approve' })).status, 'approved');
  assert.equal(new Date((await one('SELECT starts_at FROM rf_showings WHERE id=?', [a.id])).starts_at).toISOString(), at(6, 15), 'the copy is brought up to date');
  // Canceled on the calendar: shown canceled, off the card, and no answer on a released slot.
  const b = await book(t, p, c, { start_at: at(3, 17) });
  const apptB = Number((await one('SELECT appointment_id FROM rf_showings WHERE id=?', [b.id])).appointment_id);
  await cal.setAppointmentStatus(t.scope, { appointment_id: apptB, status: 'cancelled' });
  const rebooked = await book(t, p, c, { start_at: at(3, 17) });
  assert.ok(rebooked.id, 'the released time books again');
  assert.equal((await sh.listShowings(t.scope, { property_id: p.id, when: 'all' })).find((s) => s.id === b.id).status, 'canceled');
  const view2 = await sc.sellerView(await sc.readSellerLink(link.token));
  assert.ok(![...view2.upcoming, ...view2.past].some((s) => s.id === b.id), 'a canceled showing is off the card');
  await assert.rejects(sh.decideShowing(t.scope, { showing_id: b.id, decision: 'approve' }), (e) => e.statusCode === 409 && /canceled on the calendar/.test(e.message));
  const r = await anon().post(`${link.path}/showing/${b.id}?format=json`, { decision: 'approve' });
  assert.equal(r.statusCode, 409, 'nor from the card');
  assert.equal((await one('SELECT status FROM rf_showings WHERE id=?', [b.id])).status, 'requested');
});

test('a booking key replayed with the other kind is 409 and adds no second showing on the appointment (review finding: two showing rows shared one appointment)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const c = await calendarOf(t);
  const key = crypto.randomUUID();
  const a = await book(t, p, c, { request_key: key });
  await assert.rejects(book(t, p, c, { request_key: key, kind: 'open_house' }), (e) => e.statusCode === 409 && /booking key was already used/.test(e.message));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rf_showings')).n), 1);
  const again = await book(t, p, c, { request_key: key });
  assert.deepEqual([again.id, again.replay], [a.id, true], 'the same kind is still a replay');
  await sh.decideShowing(t.scope, { showing_id: a.id, decision: 'decline' });
  assert.equal(await apptStatus(a.id), 'cancelled');
});

test('feedback roll-up: rating, price view and note per showing; only on approved or done showings; at least one answer; the roll-up counts this property only', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const { p: other } = await listingHouse(t, 'Other House');
  const c = await calendarOf(t);
  const a = await book(t, p, c);
  const b = await book(t, p, c, { start_at: at(3, 17) });
  const r = await book(t, p, c, { start_at: at(3, 19) });
  const o = await book(t, other, c, { start_at: at(3, 21) });
  for (const s of [a, b, o]) await sh.decideShowing(t.scope, { showing_id: s.id, decision: 'approve' });
  await sh.setShowingStatus(t.scope, { showing_id: b.id, status: 'done' });
  await sh.addFeedback(t.scope, { showing_id: a.id, rating: '4', price_view: 'high', note: 'Loved the kitchen' });
  await sh.addFeedback(t.scope, { showing_id: b.id, rating: '2', price_view: 'high' });
  await sh.addFeedback(t.scope, { showing_id: o.id, rating: '5', price_view: 'low', note: 'Other listing note' });
  await assert.rejects(sh.addFeedback(t.scope, { showing_id: r.id, rating: '3' }), (e) => e.statusCode === 409 && /approved or done/.test(e.message));
  await assert.rejects(sh.addFeedback(t.scope, { showing_id: a.id }), /rating, a price view or a note/);
  const fb = await sh.feedbackFor(t.scope, p.id);
  assert.deepEqual(fb.map((f) => [f.rating, f.price_view, f.note]), [[4, 'high', 'Loved the kitchen'], [2, 'high', '']]);
  assert.deepEqual(sh.rollup(fb), { count: 2, rated: 2, avg_rating: '3.0', price: { low: 0, fair: 0, high: 2 } });
  const list = await sh.listShowings(t.scope, { property_id: p.id, when: 'all' });
  assert.deepEqual(list.map((s) => [s.status, s.feedback]), [['approved', 1], ['done', 1], ['requested', 0]]);
  assert.ok(list.every((s) => s.property_id === p.id && /\d/.test(s.when)));
  assert.equal((await sh.listShowings(t.scope, { when: 'upcoming' })).length, 4, 'every property when none is picked');
  const said = (await q("SELECT said FROM field_log WHERE kind='listing' AND said LIKE 'Feedback%'")).map((x) => x.said);
  assert.equal(said.length, 3);
  assert.ok(said.every((s) => !/Loved|Other listing note/.test(s)), 'feedback text stays off the Job Log');
});

test('keys, signs and lockboxes: add, hand out to a teammate, a contact or a name, hand on, return, the history newest first; lost then found; retired is final; the same label twice is 409; a listed-properties role sees office stock only (spec realty-field-listing, review focus 5)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const crew = await member(t, 'crew@example.com', ['properties.view']);
  const k = await ka.addAsset(t.scope, { kind: 'key', label: 'Front door', property_id: p.id });
  const lb = await ka.addAsset(t.scope, { kind: 'Lockbox', label: 'Box 1', serial: 'SN-100' });
  assert.deepEqual([k.status, lb.kind], ['in', 'lockbox']);
  await assert.rejects(ka.addAsset(t.scope, { kind: 'key', label: 'Front door', property_id: p.id }), (e) => e.statusCode === 409 && /already listed/.test(e.message));
  await ka.addAsset(t.scope, { kind: 'key', label: 'Front door', serial: 'copy 2', property_id: p.id }); // another serial is another item
  const riley = await contact(t, 'Riley Realtor');
  await ka.moveAsset(t.scope, { asset_id: k.id, action: 'out', to_user_id: crew.userId, note: 'For the photo shoot' });
  await ka.moveAsset(t.scope, { asset_id: k.id, action: 'out', to_contact_id: riley.id }); // handed on without coming back
  assert.equal((await ka.listAssets(t.scope, {})).find((a) => a.id === k.id).holder, 'Riley Realtor');
  await ka.moveAsset(t.scope, { asset_id: k.id, action: 'in' });
  await assert.rejects(ka.moveAsset(t.scope, { asset_id: k.id, action: 'in' }), /already in the office/);
  await ka.moveAsset(t.scope, { asset_id: lb.id, action: 'out', to_text: 'Sign crew', property_id: p.id });
  await assert.rejects(ka.moveAsset(t.scope, { asset_id: lb.id, action: 'out' }), /Say who has it/);
  await ka.moveAsset(t.scope, { asset_id: lb.id, action: 'lost' });
  await assert.rejects(ka.moveAsset(t.scope, { asset_id: lb.id, action: 'out', to_text: 'Sign crew' }), (e) => e.statusCode === 409 && /lost/.test(e.message));
  await ka.moveAsset(t.scope, { asset_id: lb.id, action: 'found' });
  await ka.moveAsset(t.scope, { asset_id: lb.id, action: 'retired' });
  await assert.rejects(ka.moveAsset(t.scope, { asset_id: lb.id, action: 'found' }), /retired/);
  const h = await ka.assetHistory(t.scope, k.id);
  assert.deepEqual(h.map((m) => [m.action, m.holder]), [['in', ''], ['out', 'Riley Realtor'], ['out', 'Pat Example']]);
  assert.equal(h[2].note, 'For the photo shoot');
  assert.deepEqual((await ka.assetHistory(t.scope, lb.id)).map((m) => [m.action, m.property_name]), [['retired', ''], ['found', ''], ['lost', ''], ['out', 'Sample Listing']]);
  assert.deepEqual((await ka.listAssets(t.scope, {})).map((a) => [a.label, a.serial, a.status]).sort(), [['Front door', '', 'in'], ['Front door', 'copy 2', 'in']], 'active = in, out and lost');
  assert.equal((await ka.listAssets(t.scope, { status: 'all' })).length, 3);
  assert.deepEqual((await ka.listAssets(t.scope, { kind: 'lockbox', status: 'retired' })).map((a) => a.label), ['Box 1']);
  const said = (await q("SELECT said FROM field_log WHERE kind='listing' ORDER BY id")).map((r) => r.said);
  assert.ok(said.includes('Key "Front door" handed out to Riley Realtor'), said.join(' | '));
  assert.ok(said.every((s) => !/photo shoot/.test(s)), 'notes stay off the Job Log');
  // properties.assigned_only with nothing listed: the property's keys are a 404; office stock (no property) is still listed.
  const limited = await member(t, 'limited@example.com', ['properties.view', 'properties.edit', 'properties.assigned_only']);
  await assert.rejects(ka.moveAsset(limited.scope(), { asset_id: k.id, action: 'out', to_text: 'Someone' }), (e) => e.statusCode === 404);
  await assert.rejects(ka.assetHistory(limited.scope(), k.id), (e) => e.statusCode === 404);
  assert.deepEqual((await ka.listAssets(limited.scope(), { status: 'all' })).map((a) => a.label), ['Box 1']);
  await assert.rejects(ka.addAsset(limited.scope(), { kind: 'sign', label: 'Yard sign', property_id: p.id }), (e) => e.statusCode === 404);
  const other = await tenant('other-keys@example.com');
  await assert.rejects(ka.moveAsset(other.scope, { asset_id: k.id, action: 'out', to_text: 'Someone' }), (e) => e.statusCode === 404);
  await assert.rejects(ka.moveAsset(t.scope, { asset_id: k.id, action: 'out', to_user_id: other.userId }), /not on this workspace/);
});

test('seller card links: one live card per property; a new card revokes the old; revoked, foreign or archived is 404; owner and tenant readers never accept a seller token', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const first = await sc.createSellerLink(t.scope, { property_id: p.id });
  assert.match(first.token, /^[a-f0-9]{32}$/);
  assert.equal(first.path, `/share/showing/${first.token}`);
  const row = await one('SELECT kind, property_id, lease_id, contact_id FROM pm_portal_links WHERE token_hash=?', [hashToken(first.token)]);
  assert.deepEqual([row.kind, Number(row.property_id), Number(row.lease_id), Number(row.contact_id)], ['seller', p.id, 0, 0]);
  const b0 = anon();
  let r = await b0.get(first.path);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.body, /Sample Listing/);
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  const second = await sc.createSellerLink(t.scope, { property_id: p.id });
  assert.equal((await b0.get(first.path)).statusCode, 404, 'the new card revoked the old');
  assert.equal((await b0.get(second.path)).statusCode, 200);
  assert.deepEqual(await sc.sellerLinkFor(t.scope, p.id).then((x) => [x.token_hint, x.path, 'token' in x]), [second.token.slice(-6), null, false], 'hashed (migration 253): the list holds the last 6 characters only');
  const { readOwnerLink } = await import('../src/pm/portal.js');
  assert.equal(await readOwnerLink(second.token), null, 'an owner portal never opens a seller card');
  assert.equal((await b0.get(`/share/owner/${second.token}`)).statusCode, 404);
  assert.equal((await b0.get(`/share/tenant/${second.token}`)).statusCode, 404);
  await sc.revokeSellerLink(t.scope, { property_id: p.id });
  r = await b0.get(second.path);
  assert.equal(r.statusCode, 404);
  assert.doesNotMatch(r.body, /Sample Listing/);
  await assert.rejects(sc.revokeSellerLink(t.scope, { property_id: p.id }), (e) => e.statusCode === 404);
  const third = await sc.createSellerLink(t.scope, { property_id: p.id });
  await q('UPDATE pm_properties SET archived_at=NOW() WHERE id=?', [p.id]);
  assert.equal((await b0.get(third.path)).statusCode, 404, 'an archived listing has no card');
  assert.equal((await b0.get(`/share/showing/${'0'.repeat(32)}`)).statusCode, 404);
  assert.equal((await b0.get('/share/showing/not-a-token')).statusCode, 404);
  const other = await tenant('other-card@example.com');
  await assert.rejects(sc.createSellerLink(other.scope, { property_id: p.id }), (e) => e.statusCode === 404);
  const acts = (await q("SELECT action FROM crm_activity WHERE action LIKE 'pm.seller_card.%' ORDER BY id")).map((x) => x.action);
  assert.deepEqual(acts, ['pm.seller_card.created', 'pm.seller_card.created', 'pm.seller_card.revoked', 'pm.seller_card.created']);
});

test('the card shows only this listing: its showings with time, agent name and status, and its feedback; never another property, the agent\'s contact details, the appointment notes, the seller\'s note or the Job Log (review focus 3)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const { p: other } = await listingHouse(t, 'Other House');
  const c = await calendarOf(t);
  const riley = await contact(t, 'Riley Realtor', { phone: '859-555-0100' });
  const a = await book(t, p, c, { agent_name: '', agent_contact_id: riley.id, notes: 'Staff only: the gate sticks' });
  const b = await book(t, p, c, { start_at: at(3, 17) });
  await book(t, other, c, { start_at: at(3, 19), agent_name: 'Morgan Otheragent' });
  await sh.decideShowing(t.scope, { showing_id: a.id, decision: 'approve', note: 'Seller private reason' });
  await sh.addFeedback(t.scope, { showing_id: a.id, rating: '4', price_view: 'fair', note: 'Loved the kitchen' });
  const link = await sc.createSellerLink(t.scope, { property_id: p.id });
  const b0 = anon();
  const json = (await b0.get(`${link.path}?format=json`)).json();
  assert.equal(json.property.name, 'Sample Listing');
  assert.deepEqual(json.upcoming.map((s) => [s.id, s.agent_name, s.status, s.can_answer]), [[a.id, 'Riley Realtor', 'approved', false], [b.id, 'Avery Agent', 'requested', true]]);
  assert.deepEqual(json.feedback.map((f) => [f.rating, f.price_label, f.note]), [[4, 'Priced about right', 'Loved the kitchen']]);
  assert.deepEqual(json.rollup, { count: 1, rated: 1, avg_rating: '4.0', price: { low: 0, fair: 1, high: 0 } });
  const html = (await b0.get(link.path)).body;
  for (const body of [JSON.stringify(json), html]) {
    assert.match(body, /Riley Realtor/);
    assert.match(body, /Loved the kitchen/);
    assert.doesNotMatch(body, /riley\.realtor@example\.com|859-555-0100|Staff only|Seller private reason|Other House|Morgan Otheragent|agent_contact_id|appointment_id|seller_note|Sam Seller/);
  }
  assert.match(html, /name="decision" value="approve"/, 'the waiting showing has its answer buttons');
  assert.equal((html.match(/name="decision" value="approve"/g) || []).length, 1, 'only the waiting one');
});

test('approve and decline from the card: logged on the job; a decline frees the time; answered twice 409; another property\'s showing 404; a past showing 409; POSTs limited per token; a malformed token opens no window (review focus 2 and 3)', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const { p: other } = await listingHouse(t, 'Other House');
  const c = await calendarOf(t);
  const prep = await lp.startListingPrep(t.scope, { property_id: p.id, list_on: at(20, 12).slice(0, 10), template_id: '0' });
  const a = await book(t, p, c);
  const b = await book(t, p, c, { start_at: at(3, 17) });
  const o = await book(t, other, c, { start_at: at(3, 19) });
  const link = await sc.createSellerLink(t.scope, { property_id: p.id });
  const b0 = anon();
  let r = await b0.post(`${link.path}/showing/${a.id}?format=json`, { decision: 'approve' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.equal(r.json().status, 'approved');
  assert.deepEqual(Object.keys(r.json()).sort(), ['id', 'status'], 'no internal id in the public answer');
  r = await b0.post(`${link.path}/showing/${a.id}?format=json`, { decision: 'decline' });
  assert.equal(r.statusCode, 409, 'answered once');
  r = await b0.post(`${link.path}/showing/${o.id}?format=json`, { decision: 'approve' });
  assert.equal(r.statusCode, 404, "another property's showing through this card");
  assert.equal((await one('SELECT status FROM rf_showings WHERE id=?', [o.id])).status, 'requested');
  r = await b0.post(`${link.path}/showing/${b.id}`, { decision: 'decline', note: 'Not that evening' });
  assert.equal(r.statusCode, 303);
  assert.equal(r.headers.location, `${link.path}?saved=declined`);
  assert.equal(await apptStatus(b.id), 'cancelled');
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='listing' ORDER BY id", [prep.id])).map((x) => x.said);
  assert.ok(said.some((s) => /^Seller approved the showing at "Sample Listing" on .* \(from the showing card\)$/.test(s)), said.join(' | '));
  assert.ok(said.some((s) => /^Seller declined the showing/.test(s)));
  const acts = (await q("SELECT action, detail FROM crm_activity WHERE action IN ('pm.showing.approved', 'pm.showing.declined') ORDER BY id")).map((x) => `${x.action} ${x.detail}`);
  assert.deepEqual(acts, ['pm.showing.approved Sample Listing (portal)', 'pm.showing.declined Sample Listing (portal)']);
  const d = await book(t, p, c, { start_at: at(3, 21) });
  await backdate(d.id);
  r = await b0.post(`${link.path}/showing/${d.id}?format=json`, { decision: 'approve' });
  assert.equal(r.statusCode, 409);
  // The POST limiter: per token, in process memory, SELLER_POSTS_PER_MIN per minute, then 429 with Retry-After.
  const { resetRateLimits } = await import('../src/api/keys.js');
  const { SELLER_POSTS_PER_MIN, sellerRate } = await import('../src/routes/pm-share.js');
  assert.equal(SELLER_POSTS_PER_MIN, 10);
  resetRateLimits();
  for (let i = 1; i <= SELLER_POSTS_PER_MIN; i += 1) assert.equal(sellerRate(link.token).ok, true, `post ${i} allowed`);
  assert.equal(sellerRate(link.token).ok, false, 'the next one is refused');
  resetRateLimits();
  let limited = 0; let last;
  for (let i = 0; i <= SELLER_POSTS_PER_MIN; i += 1) { last = await b0.post(`${link.path}/showing/${d.id}?format=json`, { decision: 'later' }); if (last.statusCode === 429) limited += 1; }
  assert.equal(limited, 1, `${SELLER_POSTS_PER_MIN} bad posts answer 400, the next 429`);
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers['retry-after']) >= 1);
  resetRateLimits();
  for (let i = 0; i <= SELLER_POSTS_PER_MIN; i += 1) assert.equal((await b0.post(`/share/showing/not-a-token-${i}/showing/${d.id}?format=json`, { decision: 'approve' })).statusCode, 404, `malformed token ${i}`);
  assert.equal(sellerRate('not-a-token-0').remaining, SELLER_POSTS_PER_MIN - 1, 'the malformed token opened no window');
  resetRateLimits();
  await sc.revokeSellerLink(t.scope, { property_id: p.id });
  assert.equal((await b0.post(`${link.path}/showing/${a.id}?format=json`, { decision: 'decline' })).statusCode, 404, 'a revoked card answers nothing');
});

test('pages: /pm/listing-prep, /pm/showings and /pm/keys answer 200 in the PM shell; start a listing prep, triage, book a showing, answer it, add feedback, make the card, add and hand out a key by browser POST; each redirects back with saved', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const c = await calendarOf(t);
  await field.createTemplate(t.scope, { name: 'Listing prep', items: [{ text: 'Photography booked', offset_days: 7 }] });
  for (const slug of ['listing-prep', 'showings', 'keys']) {
    const r = await t.b.get(`/pm/${slug}?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, `${slug}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /<body[^>]*data-app="pm"/, `${slug} renders in the PM shell`);
    assert.match(r.body, /Source:/);
  }
  let r = await t.b.post(`/pm/listing-prep?project=${t.projectId}`, { action: 'start', property_id: p.id, list_on: '2026-12-01' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  const m = /^\/pm\/listing-prep\?project=\d+&job=(\d+)&saved=start$/.exec(r.headers.location);
  assert.ok(m, r.headers.location);
  const jobId = Number(m[1]);
  r = await t.b.get(`/pm/listing-prep?project=${t.projectId}&job=${jobId}&format=json`);
  const vm = r.json();
  assert.deepEqual(vm.extra.punch_list.items.map((i) => [i.text, i.due_on]), [['Photography booked', '2026-11-24']]);
  assert.deepEqual(vm.tables.map((x) => x.title), ['Listings in prep', 'Punch list', 'Findings']);
  const itemId = vm.extra.punch_list.items[0].id;
  r = await t.b.post(`/pm/listing-prep?project=${t.projectId}`, { action: 'disposition', job: jobId, item_id: itemId, disposition: 'disclose' });
  assert.equal(r.statusCode, 302);
  assert.equal((await one('SELECT disposition FROM field_checklist_items WHERE id=?', [itemId])).disposition, 'disclose');
  r = await t.b.post(`/pm/listing-prep?project=${t.projectId}`, { action: 'list-date', job_id: jobId, list_on: '2026-12-08' });
  assert.equal(r.statusCode, 302);
  assert.equal(field.fmtDate((await one('SELECT due_on FROM field_checklist_items WHERE id=?', [itemId])).due_on), '2026-12-01');
  const key = crypto.randomUUID();
  r = await t.b.post(`/pm/showings?project=${t.projectId}`, { action: 'request', property_id: p.id, calendar_id: c.id, date: at(3, 15).slice(0, 10), time: '15:00', agent_name: 'Avery Agent', request_key: key });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  assert.equal(r.headers.location, `/pm/showings?project=${t.projectId}&property_id=${p.id}&saved=request`);
  const showing = await one('SELECT id, status FROM rf_showings');
  r = await t.b.post(`/pm/showings?project=${t.projectId}`, { action: 'answer', showing_id: showing.id, decision: 'approve' });
  assert.equal(r.statusCode, 302);
  r = await t.b.post(`/pm/showings?project=${t.projectId}`, { action: 'feedback', showing_id: showing.id, rating: '5', price_view: 'fair', note: 'Bright rooms' });
  assert.equal(r.statusCode, 302);
  r = await t.b.post(`/pm/showings?project=${t.projectId}`, { action: 'seller-link', property_id: p.id });
  assert.equal(r.statusCode, 200, 'migration 253: the card address is shown once, on the answer page, not on a redirect');
  assert.match(r.body, /\/share\/showing\/[a-f0-9]{32}/);
  const sj = (await t.b.get(`/pm/showings?project=${t.projectId}&property_id=${p.id}&when=all&format=json`)).json();
  assert.deepEqual(sj.extra.showings.map((s) => [s.status, s.feedback]), [['approved', 1]]);
  assert.deepEqual(sj.extra.rollup, { count: 1, rated: 1, avg_rating: '5.0', price: { low: 0, fair: 1, high: 0 } });
  assert.match(sj.extra.seller_link.token_hint, /^[a-f0-9]{6}$/); assert.equal(sj.extra.seller_link.path, null, 'a later visit holds no working address');
  r = await t.b.post(`/pm/keys?project=${t.projectId}`, { action: 'add', kind: 'sign', label: 'Yard sign 1', property_id: p.id });
  assert.equal(r.statusCode, 302);
  const asset = await one('SELECT id FROM rf_assets');
  assert.equal(r.headers.location, `/pm/keys?project=${t.projectId}&asset=${asset.id}&saved=add`);
  r = await t.b.post(`/pm/keys?project=${t.projectId}`, { action: 'move', asset_id: asset.id, move: 'out', to_text: 'Sign crew' });
  assert.equal(r.statusCode, 302);
  const kj = (await t.b.get(`/pm/keys?project=${t.projectId}&asset=${asset.id}&format=json`)).json();
  assert.deepEqual(kj.extra.assets.map((a) => [a.label, a.status, a.holder]), [['Yard sign 1', 'out', 'Sign crew']]);
  assert.deepEqual(kj.extra.history.map((h) => h.action), ['out']);
  r = await t.b.post(`/pm/keys?project=${t.projectId}&format=json`, { action: 'move', asset_id: asset.id, move: 'found' });
  assert.equal(r.statusCode, 409, 'an out sign cannot be found');
  const html = (await t.b.get(`/pm/keys?project=${t.projectId}`)).body;
  assert.doesNotMatch(html, /name="[a-z_]*code[a-z_]*"/i, 'no field for a code');
  assert.match(html, /Never type a lockbox or door code/);
});

test('permissions: properties.view reads the three pages; a write without properties.edit is 403 and writes nothing; starting listing prep also needs jobs.edit; without the pm app the pages are the locked page', async () => {
  const t = await tenant();
  const { p } = await listingHouse(t);
  const viewer = await member(t, 'viewer@example.com', ['properties.view']);
  for (const slug of ['listing-prep', 'showings', 'keys']) assert.equal((await viewer.b.get(`/pm/${slug}?project=${t.projectId}`)).statusCode, 200, slug);
  let r = await viewer.b.post(`/pm/keys?project=${t.projectId}&format=json`, { action: 'add', kind: 'key', label: 'Front door' });
  assert.equal(r.statusCode, 403);
  r = await viewer.b.post(`/pm/showings?project=${t.projectId}&format=json`, { action: 'seller-link', property_id: p.id });
  assert.equal(r.statusCode, 403);
  const editor = await member(t, 'editor@example.com', ['properties.view', 'properties.edit']);
  r = await editor.b.post(`/pm/listing-prep?project=${t.projectId}&format=json`, { action: 'start', property_id: p.id, list_on: '2026-12-01' });
  assert.equal(r.statusCode, 403, 'starting a job needs jobs.edit');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rf_assets')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_portal_links')).n), 0);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_jobs WHERE type='Listing prep'")).n), 0);
  const none = await member(t, 'none@example.com', ['jobs.view']);
  r = await none.b.get(`/pm/showings?project=${t.projectId}&format=json`);
  assert.equal(r.statusCode, 403, 'team.denied answers 403');
  assert.equal(r.json().denied, 'properties.view');
  assert.doesNotMatch(r.body, /Sample Listing/, 'without properties.view the page is the denied note');
  await setWorkspaceApps(t.workspaceId, ['pm'], { status: 'canceled', source: 'owner' });
  for (const slug of ['listing-prep', 'showings', 'keys']) {
    r = await t.b.get(`/pm/${slug}?project=${t.projectId}`);
    assert.equal(r.statusCode, 403, slug);
    assert.match(r.body, /Property Management is not enabled/);
  }
});

test('screenshot labels and the STATE entry name the three listing pages and the seller card', () => {
  const shot = fs.readFileSync(new URL('../scripts/shot.mjs', import.meta.url), 'utf8');
  for (const s of ['listing-prep', 'showings', 'keys']) assert.ok(shot.includes(`'/pm/${s}'`), `shot.mjs shoots /pm/${s}`);
  const state = fs.readFileSync(new URL('../docs/project/STATE.md', import.meta.url), 'utf8');
  assert.match(state, /^## 2026-10-12 — Property Management RF7: listing field work \(prep, showings, seller card, keys and signs\)$/m);
  assert.match(state, /221_realty_listing_prep/);
  assert.match(state, /\/share\/showing\/<token>/);
});
