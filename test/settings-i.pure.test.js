// test/settings-i.pure.test.js — lane I (migration 331): the pure rules in src/field/settings-core.js. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as c from '../src/field/settings-core.js';
import { PERMISSIONS, RESTRICTIONS, DEFAULT_ROLES } from '../src/field/team.js';
import { NOTIFICATION_KINDS, KIND_LABELS, offByDefault } from '../src/crm/comm-rules.js';

const KNOWN = new Set([...PERMISSIONS, ...RESTRICTIONS]);

test('RX-14: every grouped key is a real permission and each permission sits in one group', () => {
  const all = c.PERMISSION_GROUPS.flatMap(g => g.keys);
  for (const k of all) assert.ok(KNOWN.has(k), k);
  assert.equal(new Set(all).size, all.length);
  for (const k of PERMISSIONS) assert.ok(all.includes(k), `${k} has no group`);
});
test('RX-14: group state and toggle; a toggle never adds an assigned-only restriction', () => {
  const g = c.PERMISSION_GROUPS.find(x => x.key === 'jobs');
  assert.equal(c.groupState(g, []), 'none');
  assert.equal(c.groupState(g, ['jobs.view']), 'some');
  const on = c.toggleGroup([], 'jobs', true);
  assert.deepEqual(on.sort(), ['jobs.edit', 'jobs.view']);
  assert.equal(c.groupState(g, ['jobs.view', 'jobs.edit', 'jobs.assigned_only']), 'all');
  assert.deepEqual(c.toggleGroup(['jobs.view', 'jobs.edit', 'money.view'], 'jobs', false), ['money.view']);
  assert.throws(() => c.toggleGroup([], 'nope', true), /Unknown permission group/);
});
test('RX-13: six standard roles with our own names, valid keys, no duplicates', () => {
  assert.equal(c.STANDARD_ROLES.length, 6);
  assert.equal(new Set(c.STANDARD_ROLES.map(r => r.name.toLowerCase())).size, 6);
  for (const r of c.STANDARD_ROLES) { assert.ok(/^#[0-9a-f]{6}$/i.test(r.color)); assert.ok(r.description.length > 10); for (const k of r.permissions) assert.ok(KNOWN.has(k), `${r.name}: ${k}`); }
  assert.ok(!c.STANDARD_ROLES.some(r => r.permissions.includes('admin') && r.name !== 'Company Admin'), 'only the company admin manages the team');
});
test('RX-14: reset finds a standard or built-in preset by name, else null', () => {
  assert.deepEqual(c.presetFor('field TECH'), c.STANDARD_ROLES.find(r => r.name === 'Field Technician').permissions);
  assert.deepEqual(c.presetFor('Sales rep'), c.STANDARD_ROLES.find(r => r.name === 'Sales Representative').permissions);
  assert.deepEqual(c.presetFor('Crew', DEFAULT_ROLES), DEFAULT_ROLES.find(r => r.name === 'Crew').permissions);
  assert.equal(c.presetFor('My own role', DEFAULT_ROLES), null);
});
test('RX-16: role look accepts #rrggbb and a short description only', () => {
  assert.deepEqual(c.roleLook({ color: '#1F7A8C', description: ' Runs  jobs ' }), { color: '#1F7A8C', description: 'Runs jobs' });
  assert.deepEqual(c.roleLook({}), { color: null, description: null });
  assert.throws(() => c.roleLook({ color: 'teal' }), /colour/);
  assert.throws(() => c.roleLook({ description: 'x'.repeat(256) }), /at most 255/);
});
test('RX-11: member search and filters', () => {
  const m = [{ name: 'Ann Lee', email: 'ann@x.co', phone: '859-555-0100', job_title: 'Estimator', status: 'active', field_role_name: 'Sales rep' }, { name: 'Bo', email: 'bo@x.co', status: 'deactivated', workspace_role: 'member' }];
  assert.equal(c.filterMembers(m, { q: '0100' }).length, 1);
  assert.equal(c.filterMembers(m, { q: 'estim' })[0].name, 'Ann Lee');
  assert.equal(c.filterMembers(m, { status: 'deactivated' })[0].name, 'Bo');
  assert.equal(c.filterMembers(m, { role: 'Sales rep' }).length, 1);
  assert.equal(c.filterMembers(m).length, 2);
});
test('RX-12: several emails at once; duplicates folded, bad ones reported, a cap', () => {
  const r = c.parseEmails('A@x.co, b@x.co;a@x.co\nnot-an-email  c@y.org');
  assert.deepEqual(r.good, ['a@x.co', 'b@x.co', 'c@y.org']);
  assert.deepEqual(r.bad, ['not-an-email']);
  assert.throws(() => c.parseEmails(Array.from({ length: 26 }, (_, i) => `u${i}@x.co`).join(',')), /at most 25/);
});
test('RX-11: seat cap counts members plus pending; blank means no cap', () => {
  assert.deepEqual(c.seatCheck(null, 7), { ok: true, cap: null, used: 7, left: null });
  assert.equal(c.seatCheck(5, 4, 1).ok, true);
  assert.equal(c.seatCheck(5, 5, 1).ok, false);
  assert.equal(c.seatCheck(5, 3, 3).ok, false);
  assert.equal(c.seatCheck(5, 9, 0).left, 0);
  assert.throws(() => c.seatCheck('abc', 1), /Seat cap/);
});
test('RX-01 / RX-03: company profile fields are checked; links become https', () => {
  const f = c.profileFields({ legal_name: ' Acme  Roofing LLC ', phone: '(859) 555-0100', email: 'Office@Acme.co', website: 'acme.co', facebook_url: 'https://facebook.com/acme', x_url: 'x.com/acme', description: 'Roof repair', license_number: 'KY-123', country: 'us' });
  assert.equal(f.legal_name, 'Acme Roofing LLC');
  assert.equal(f.email, 'office@acme.co');
  assert.equal(f.website, 'https://acme.co');
  assert.equal(f.x_url, 'https://x.com/acme');
  assert.equal(f.country, 'US');
  assert.equal(f.instagram_url, null);
  assert.throws(() => c.profileFields({ description: 'x'.repeat(251) }), /at most 250/);
  assert.throws(() => c.profileFields({ phone: 'call me' }), /Phone/);
  assert.throws(() => c.profileFields({ email: 'nope' }), /valid email/);
  assert.throws(() => c.profileFields({ website: 'javascript:alert(1)' }), /web address/);
  assert.throws(() => c.profileFields({ linkedin_url: 'ftp://x.co/y' }), /web address/);
  assert.equal(c.profileFields({}, { legal_name: 'Keep' }).legal_name, 'Keep');
});
test('RX-08 / RX-09 / RX-40 / RX-51: preferences', () => {
  const p = c.preferenceFields({ units: 'Metric', currency: 'cad', limit_costing_to_managers: '1', team_seat_cap: '10', catalog_default_waste_pct: '10%', catalog_default_tax_pct: '6' });
  assert.deepEqual(p, { units: 'metric', currency: 'CAD', proposal_rep_signature: null, limit_costing_to_managers: 1, team_seat_cap: 10, catalog_default_waste_pct: 10, catalog_default_tax_pct: 6, proposal_profit_type: 'margin', proposal_default_rate_bp: null, proposal_min_rate_bp: null, job_card_title: 'job', default_job_folders: null }); // Roofr L5 adds card title + folders. L2 (RX-w6-10): the proposal defaults start as margin, none, none
  const m = c.preferenceFields({ proposal_profit_type: 'Markup', proposal_default_pct: '35', proposal_min_pct: '20%' }, {});
  assert.deepEqual([m.proposal_profit_type, m.proposal_default_rate_bp, m.proposal_min_rate_bp], ['markup', 3500, 2000]);
  assert.equal(c.preferenceFields({ proposal_default_pct: '' }, { proposal_default_rate_bp: 3000 }).proposal_default_rate_bp, null, 'blank clears');
  assert.equal(c.preferenceFields({}, { proposal_default_rate_bp: 3000, proposal_profit_type: 'markup' }).proposal_default_rate_bp, 3000, 'absent keeps');
  assert.throws(() => c.preferenceFields({ proposal_profit_type: 'profit' }), /margin or markup/);
  assert.throws(() => c.preferenceFields({ proposal_default_pct: '100' }), /Default profit/);
  assert.equal(c.preferenceFields({ team_seat_cap: '' }, { team_seat_cap: 4 }).team_seat_cap, null);
  assert.equal(c.preferenceFields({}, { limit_costing_to_managers: 1, units: 'metric' }).limit_costing_to_managers, 1);
  assert.equal(c.preferenceFields({ limit_costing_to_managers: ['0', '1'] }, {}).limit_costing_to_managers, 1, 'form: hidden 0 then ticked 1');
  assert.equal(c.preferenceFields({ limit_costing_to_managers: '0' }, { limit_costing_to_managers: 1 }).limit_costing_to_managers, 0, 'form: unticked clears');
  assert.throws(() => c.preferenceFields({ units: 'furlongs' }), /Units/);
  assert.throws(() => c.preferenceFields({ currency: 'EUR' }), /Currency/);
  assert.throws(() => c.preferenceFields({ catalog_default_waste_pct: '80' }), /0 to 50/);
  assert.throws(() => c.preferenceFields({ team_seat_cap: '0' }), /Seat cap/);
});
test('RX-08 / RX-09: unit and currency display helpers', () => {
  assert.deepEqual(c.lengthIn(10, 'metric'), { value: 3.05, unit: 'm' });
  assert.deepEqual(c.lengthIn(10, 'imperial'), { value: 10, unit: 'ft' });
  assert.deepEqual(c.areaIn(100, 'metric'), { value: 9.29, unit: 'm²' });
  assert.equal(c.moneyIn(123456, 'USD'), '$1,234.56');
  assert.equal(c.moneyIn(123456, 'CAD'), 'CA$1,234.56');
});
test('RX-26: own profile fields', () => {
  const f = c.userProfileFields({ phone: '859 555 0100', job_title: 'Estimator', bio: 'Ten years on roofs.', photo_url: 'https://cdn.example/a.jpg' });
  assert.equal(f.job_title, 'Estimator');
  assert.throws(() => c.userProfileFields({ bio: 'x'.repeat(501) }), /at most 500/);
  assert.throws(() => c.userProfileFields({ photo_url: 'data:image/png;base64,AAAA' }), /web address/);
  assert.equal(c.userProfileFields({}, { job_title: 'Keep' }).job_title, 'Keep');
});
test('RX-36: columns always keep the name and drop unknown keys', () => {
  assert.deepEqual(c.normalizeColumns(null), c.DEFAULT_CATALOG_COLUMNS);
  assert.deepEqual(c.normalizeColumns(['cost', 'bogus', 'supplier']), ['name', 'cost', 'supplier']);
  assert.deepEqual(c.normalizeColumns('["sku","name"]'), ['sku', 'name']);
  assert.deepEqual(c.normalizeColumns([]), c.DEFAULT_CATALOG_COLUMNS);
});
test('RX-36 / RX-37: sort and supplier filter', () => {
  const items = [{ id: 2, name: 'b', supplier: 'ABC', sort_order: 20 }, { id: 3, name: 'C', supplier: '', sort_order: 10 }, { id: 1, name: 'a', supplier: 'abc', sort_order: 30 }];
  assert.deepEqual(c.sortItems(items, 'name_asc').map(i => i.name), ['a', 'b', 'C']);
  assert.deepEqual(c.sortItems(items, 'name_desc').map(i => i.name), ['C', 'b', 'a']);
  assert.deepEqual(c.sortItems(items, 'newest').map(i => i.id), [3, 2, 1]);
  assert.deepEqual(c.sortItems(items, 'oldest').map(i => i.id), [1, 2, 3]);
  assert.deepEqual(c.sortItems(items, 'manual').map(i => i.id), [3, 2, 1]);
  assert.equal(c.filterBySupplier(items, 'ABC').length, 2);
  assert.deepEqual(c.filterBySupplier(items, '(none)').map(i => i.id), [3]);
  assert.equal(c.filterBySupplier(items, '').length, 3);
  assert.deepEqual(c.orderPositions(['3', 3, 'x', '1', '2']), [{ id: 3, sort_order: 10 }, { id: 1, sort_order: 20 }, { id: 2, sort_order: 30 }]);
});
test('RX-39: catalog stats', () => {
  const s = c.catalogStats([{ active: 1, supplier: 'ABC', cost_cents: 100 }, { active: 1, supplier: ' ', cost_cents: null }, { active: 0, supplier: 'Z', cost_cents: 5 }, { supplier: 'abc', cost_cents: 0 }]);
  assert.deepEqual({ ...s, suppliers: s.suppliers }, { items: 3, with_supplier: 2, without_supplier: 1, with_cost: 2, without_cost: 1, suppliers: ['abc'] });
});
test('RX-44: the export header is the import header, uuid first, and cost is dollars', () => {
  const csv = c.catalogCsv([{ public_id: '11111111-1111-1111-1111-111111111111', name: 'Ridge cap, 20 lf', type: 'material', measure_key: 'ridge_ft', measure_keys: ['ridge_ft', 'hip_ft'], coverage: 20, unit: 'bundle', cost_cents: 4599, waste_pct: 5, tax_pct: 0, supplier: 'ABC', sku: '', pitch_band: 'any', category: null }]);
  const [head, row] = csv.trim().split('\r\n');
  assert.equal(head, c.EXPORT_COLUMNS.join(','));
  assert.ok(row.startsWith('11111111-1111-1111-1111-111111111111,"Ridge cap, 20 lf",material,ridge_ft,ridge_ft+hip_ft,20,bundle,45.99,5,0,ABC,'));
  assert.equal(c.catalogCsv([{ name: '=SUM(A1)', public_id: 'u' }]).includes("'=SUM(A1)"), true, 'formula guard from util/csv');
});
test('RX-05 / RX-06: fifteen new notification kinds have labels, start off, and fit the 24-character column', async () => {
  const csrc = await import('../src/field/catalog.js'); void csrc;
  assert.equal(Object.keys(c.NEW_NOTIFICATION_KINDS).length, 15);
  for (const k of Object.keys(c.NEW_NOTIFICATION_KINDS)) { assert.ok(NOTIFICATION_KINDS.includes(k)); assert.ok(KIND_LABELS[k]); assert.ok(offByDefault(k)); assert.ok(k.length <= 24, k); }
  assert.equal(NOTIFICATION_KINDS.length, new Set(NOTIFICATION_KINDS).size);
  const out = c.applyChannel([{ kind: 'a', email: true, sms: true }], 'email', false);
  assert.deepEqual(out, [{ kind: 'a', email: false, sms: true }]);
  assert.throws(() => c.applyChannel([], 'carrier-pigeon', true), /Channel/);
});
test('RX-07: share defaults validate trigger and addresses', () => {
  assert.deepEqual(c.shareDefaultsFields('report_completed', 'A@x.co, b@x.co'), { trigger_key: 'report_completed', emails: ['a@x.co', 'b@x.co'] });
  assert.deepEqual(c.shareDefaultsFields('invoice_sent', '').emails, []);
  assert.throws(() => c.shareDefaultsFields('nope', 'a@x.co'), /Unknown share trigger/);
  assert.throws(() => c.shareDefaultsFields('invoice_sent', 'a@x.co, junk'), /Not an email/);
});
test('migration 331: additive, no charset, own file only', () => {
  const sql = fs.readFileSync(new URL('../migrations/331_settings_roles_catalog_i.sql', import.meta.url), 'utf8');
  assert.ok(!/CHARACTER SET|COLLATE|DROP |RENAME |MODIFY |TRUNCATE/i.test(sql.replace(/--.*$/gm, '')));
  for (const t of ['workspace_profile', 'user_profiles', 'share_defaults', 'catalog_view_prefs']) assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${t}`), t);
  assert.equal(fs.readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.startsWith('331_')).length, 1);
});
test('RX-27: the email-change code is six digits and bound to the person', async () => {
  const m = await import('../src/account-email.js');
  for (let i = 0; i < 50; i++) assert.match(m.newCode(), /^\d{6}$/);
  assert.notEqual(m.codeHash(1, '123456'), m.codeHash(2, '123456'));
  assert.equal(m.codeHash(1, ' 123456 '), m.codeHash(1, '123456'));
  assert.match(m.codeHash(1, '123456'), /^[0-9a-f]{64}$/);
});
test('RX-04: Settings > Company links to the plans page', () => {
  const html = fs.readFileSync(new URL('../views/settings/company.ejs', import.meta.url), 'utf8');
  assert.ok(html.includes('href="/settings/plan"'));
  const partial = fs.readFileSync(new URL('../views/partials/roofr-rep-signature.ejs', import.meta.url), 'utf8');
  const visibleCopy = (html + partial).replace(/<%[\s\S]*?%>/g, '');
  assert.ok(!/roofr/i.test(visibleCopy), 'our own words only');
});
