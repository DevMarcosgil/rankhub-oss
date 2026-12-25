// test/crm.contacts-w11.pure.test.js — GoHighLevel parity W1.1 (contacts list, contact detail, tags): the rules that need no database.
// Advanced filters (relative dates, DND, numbers, groups), list columns / sorting / saved choices, other emails and phones,
// the profile picture check, the birthday check and the duplicate keys. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as adv from '../src/crm/contact-filters.js';
import * as cfg from '../src/crm/contact-config.js';
import { keysOf } from '../src/crm/contact-dupes.js';

const ctx = { today: '2026-11-18', toUtc: (d) => new Date(`${d}T05:00:00Z`), dealSql: '', dealArgs: [] };

// ---------- advanced filters ----------
test('day ranges: today, week (Monday first), month, quarter, year and the relative ones', () => {
  const t = '2026-11-18'; // a Wednesday
  assert.deepEqual(adv.dayRange('today', t), ['2026-11-18', '2026-11-19']);
  assert.deepEqual(adv.dayRange('tomorrow', t), ['2026-11-19', '2026-11-20']);
  assert.deepEqual(adv.dayRange('yesterday', t), ['2026-11-17', '2026-11-18']);
  assert.deepEqual(adv.dayRange('this_week', t), ['2026-11-16', '2026-11-23']);
  assert.deepEqual(adv.dayRange('this_month', t), ['2026-11-01', '2026-12-01']);
  assert.deepEqual(adv.dayRange('this_quarter', t), ['2026-10-01', '2027-01-01']);
  assert.deepEqual(adv.dayRange('this_year', t), ['2026-01-01', '2027-01-01']);
  assert.deepEqual(adv.dayRange('in_next', t, { value: 3, unit: 'days' }), ['2026-11-18', '2026-11-22']);
  assert.deepEqual(adv.dayRange('in_last', t, { value: 1, unit: 'weeks' }), ['2026-11-11', '2026-11-19']);
  assert.deepEqual(adv.dayRange('less_than', t, { value: 2, unit: 'months' }), ['2026-09-18', '2026-11-19']);
  assert.deepEqual(adv.dayRange('between', t, { value: '2026-01-01', value2: '2026-01-31' }), ['2026-01-01', '2026-02-01']);
  assert.equal(adv.dayRange('before', t, { value: '2026-01-01' }), null);
});

test('month maths keeps the last day of a short month', () => {
  assert.equal(adv.addMonths('2026-03-31', -1), '2026-02-28');
  assert.equal(adv.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(adv.addMonths('2027-02-28', 12), '2028-02-28');
});

test('normalizeAdv: groups of filters, a flat list is one group, blank rows are dropped, every part is checked', () => {
  const g = adv.normalizeAdv([[{ field: 'birthday', op: 'this_month' }, { field: 'name', op: 'contains', value: ' Ann ' }], [{ field: 'age', op: 'gte', value: '65' }]]);
  assert.equal(g.length, 2);
  assert.deepEqual(g[0][1], { field: 'name', op: 'contains', value: 'Ann' });
  assert.deepEqual(g[1][0], { field: 'age', op: 'gte', value: 65 });
  assert.equal(adv.normalizeAdv([{ field: 'city', op: 'is', value: 'Richmond' }]).length, 1, 'a flat list is one group');
  assert.deepEqual(adv.normalizeAdv([[{ field: '', op: '' }]]), []);
  assert.deepEqual(adv.normalizeAdv(''), []);
  assert.throws(() => adv.normalizeAdv([[{ field: 'password', op: 'is', value: 'x' }]]), /Unknown filter field/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'name', op: 'between', value: 'a' }]]), /cannot be filtered/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'birthday', op: 'on', value: '2026-02-30' }]]), /real date/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'created', op: 'between', value: '2026-02-01', value2: '2026-01-01' }]]), /comes before/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'created', op: 'more_than', value: '-1' }]]), /whole number/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'dnd', op: 'on', value: 'fax' }]]), /sms, email or any/);
  assert.throws(() => adv.normalizeAdv([[{ field: 'assoc', op: 'has', value: 'object:abc' }]]), /company, deal or a record type/);
  assert.throws(() => adv.normalizeAdv(Array.from({ length: 6 }, () => [{ field: 'name', op: 'is_empty' }])), /up to 5 groups/);
  assert.throws(() => adv.normalizeAdv('{not json'), /not valid JSON/);
});

test('groupsFromForm folds the page rows adv_<group>_<n>_<part> back into groups and drops blank rows', () => {
  const g = adv.groupsFromForm({ adv_0_0_field: 'city', adv_0_0_op: 'is', adv_0_0_value: 'Lexington', adv_0_1_field: '', adv_0_1_op: 'is', adv_1_0_field: 'age', adv_1_0_op: 'lt', adv_1_0_value: '30', other: 'x' });
  assert.deepEqual(g.map((x) => x.length), [1, 1]);
  assert.equal(g[1][0].field, 'age');
});

test('advSql: groups OR together, filters inside a group AND, and every value is a bound parameter', () => {
  const groups = adv.normalizeAdv([[{ field: 'name', op: 'contains', value: '100%_x' }, { field: 'open_deals', op: 'gte', value: 2 }], [{ field: 'owner', op: 'is', value: 'none' }]]);
  const r = adv.advSql(groups, ctx);
  assert.match(r.sql, /^ AND \(\(.* AND .*\) OR \(.*\)\)$/);
  assert.deepEqual(r.args, ['%100\\%\\_x%', 2]);
  assert.ok(!r.sql.includes('100'), 'no user value is pasted into the SQL');
  assert.equal(adv.advSql([], ctx).sql, '');
});

test('advSql: dates use the workspace day boundaries for a DATETIME and the plain day for a DATE', () => {
  const created = adv.advSql(adv.normalizeAdv([[{ field: 'created', op: 'today' }]]), ctx);
  assert.deepEqual(created.args.map((d) => d.toISOString()), ['2026-11-18T05:00:00.000Z', '2026-11-19T05:00:00.000Z']);
  const bday = adv.advSql(adv.normalizeAdv([[{ field: 'birthday', op: 'this_month' }]]), ctx);
  assert.deepEqual(bday.args, ['2026-11-01', '2026-12-01']);
  const older = adv.advSql(adv.normalizeAdv([[{ field: 'birthday', op: 'more_than', value: 65, unit: 'years' }]]), ctx);
  assert.deepEqual(older.args, ['1961-11-18'], 'born more than 65 years ago');
  assert.match(adv.advSql(adv.normalizeAdv([[{ field: 'birthday', op: 'is_empty' }]]), ctx).sql, /IS NULL/);
});

test('advSql: age ignores contacts with no birthday; DND and linked records use their own tables', () => {
  const age = adv.advSql(adv.normalizeAdv([[{ field: 'age', op: 'between', value: 20, value2: 30 }]]), ctx);
  assert.match(age.sql, /c\.birthday IS NOT NULL AND TIMESTAMPDIFF\(YEAR/);
  assert.deepEqual(age.args, [20, 30]);
  const dnd = adv.advSql(adv.normalizeAdv([[{ field: 'dnd', op: 'on', value: 'any' }]]), ctx);
  assert.match(dnd.sql, /crm_consent/); assert.deepEqual(dnd.args, ['sms', 'email']);
  assert.match(adv.advSql(adv.normalizeAdv([[{ field: 'dnd', op: 'off', value: 'sms' }]]), ctx).sql, /NOT EXISTS|NOT \(?EXISTS|NOT EXISTS/);
  const obj = adv.advSql(adv.normalizeAdv([[{ field: 'assoc', op: 'has', value: 'object:7' }]]), ctx);
  assert.match(obj.sql, /crm_object_links/); assert.deepEqual(obj.args, [7]);
  const none = adv.advSql(adv.normalizeAdv([[{ field: 'assoc', op: 'none', value: 'deal' }]]), { ...ctx, dealSql: ' AND 1=1', dealArgs: [] });
  assert.match(none.sql, /NOT EXISTS \(SELECT 1 FROM crm_opportunities/);
});

// ---------- list columns, sorting, saved choices ----------
test('sorting: a known column sorts, an unknown one is ignored, blanks sort last, and the id breaks ties', () => {
  assert.equal(cfg.sortOf('tags:asc'), null, 'tags cannot be sorted');
  assert.equal(cfg.sortOf('password:asc'), null);
  assert.deepEqual(cfg.sortOf('name:desc'), { key: 'name', dir: 'desc', sql: 'c.name', text: false });
  assert.equal(cfg.sortOf('name').dir, 'asc', 'a text column starts A to Z');
  assert.equal(cfg.sortOf('added').dir, 'desc', 'a date starts newest first');
  assert.equal(cfg.orderSql(null), 'c.created_at DESC, c.id DESC', 'the old order is the default');
  const sql = cfg.orderSql(cfg.sortOf('email:asc'));
  assert.match(sql, /^\(c\.email IS NULL OR c\.email = ''\) ASC, c\.email ASC, c\.id ASC$/);
  assert.ok(!/;|--/.test(sql));
});

test('saved choices are checked: columns, rows per page, search fields, form fields and sections', () => {
  assert.deepEqual(cfg.USER_KEYS.list_columns(['email', 'name', 'city']), ['email', 'city'], 'the name column is always there and never saved');
  assert.deepEqual(cfg.USER_KEYS.list_columns(''), []);
  assert.throws(() => cfg.USER_KEYS.list_columns(['email', 'ssn']), /not one of the choices/);
  assert.equal(cfg.USER_KEYS.page_size('50'), 50);
  assert.throws(() => cfg.USER_KEYS.page_size('7'), /Rows per page/);
  assert.throws(() => cfg.PROJECT_KEYS.search_fields([]), /choose at least 1/);
  assert.deepEqual(cfg.PROJECT_KEYS.add_fields(['email', 'phone']), ['name', 'email', 'phone'], 'the Add form always asks for a name');
  assert.throws(() => cfg.PROJECT_KEYS.detail_fields(['status_key']), /not one of the choices/);
  assert.equal(cfg.PROJECT_KEYS.search_regex('1'), true);
  assert.equal(cfg.PROJECT_KEYS.autosave('0'), false);
  const order = cfg.orderedSections({ detail_sections: ['notes', 'jobs'] });
  assert.deepEqual(order.slice(0, 3), ['details', 'notes', 'jobs'], 'details is always first when it was not saved; the chosen order follows');
  assert.ok(!order.includes('feed'), 'a section left out is hidden');
});

// ---------- other emails and phones ----------
test('other emails: lower-cased, unique, never the main email, and a bad address is refused', () => {
  assert.deepEqual(cfg.cleanExtraEmails(['A@Example.com', 'a@example.com', 'main@example.com', ' b@example.com '], 'main@example.com'), ['a@example.com', 'b@example.com']);
  assert.deepEqual(cfg.cleanExtraEmails('x@example.com; y@example.com z@example.com'), ['x@example.com', 'y@example.com', 'z@example.com']);
  assert.deepEqual(cfg.cleanExtraEmails(['', ' ']), []);
  assert.throws(() => cfg.cleanExtraEmails(['nope']), /not an email address/);
  assert.throws(() => cfg.cleanExtraEmails(Array.from({ length: 11 }, (_, i) => `u${i}@example.com`)), /up to 10/);
});

test('other phones: a label is kept, the main number and repeats are dropped, a short one is refused', () => {
  const out = cfg.cleanExtraPhones([{ label: 'Home', value: '(859) 555-0101' }, '859-555-0101', '859 555 0102', { value: '' }], '859-555-0102');
  assert.deepEqual(out, [{ label: 'Home', value: '(859) 555-0101' }]);
  assert.throws(() => cfg.cleanExtraPhones(['123']), /not a phone number/);
  assert.deepEqual(cfg.readExtraList('["a@example.com",{"value":"859","label":"x"},""]'), [{ value: 'a@example.com' }, { value: '859', label: 'x' }]);
  assert.deepEqual(cfg.readExtraList('not json'), []);
  assert.deepEqual(cfg.phonesFromForm({ extra_phone: ['111', '222'], extra_phone_label: ['Home', ''] }), [{ value: '111', label: 'Home' }, { value: '222', label: '' }]);
  assert.equal(cfg.phonesFromForm({}), undefined, 'a form without the fields leaves the lists alone');
  assert.deepEqual(cfg.emailsFromForm({ extra_email: 'one@example.com' }), ['one@example.com']);
});

// ---------- birthday ----------
test('birthday: YYYY-MM-DD, a real past date, empty clears, undefined leaves it alone', () => {
  assert.equal(cfg.birthdayOf(undefined), undefined);
  assert.equal(cfg.birthdayOf(''), null);
  assert.equal(cfg.birthdayOf('1980-02-29'), '1980-02-29');
  assert.throws(() => cfg.birthdayOf('1981-02-29'), /real date/);
  assert.throws(() => cfg.birthdayOf('03/04/1980'), /YYYY-MM-DD/);
  assert.throws(() => cfg.birthdayOf('2999-01-01'), /future/);
  assert.throws(() => cfg.birthdayOf('1850-01-01'), /before 1900/);
});

// ---------- profile picture ----------
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
test('picture: a real small image passes; script, a renamed file, an oversize file and a link are refused', () => {
  const p = cfg.photoFromDataUrl(PNG);
  assert.equal(p.mime, 'image/png'); assert.ok(p.bytes.length > 20 && p.bytes.length < 200);
  assert.throws(() => cfg.photoFromDataUrl('data:image/svg+xml;base64,PHN2Zy8+'), /PNG, JPEG, WebP or GIF/);
  assert.throws(() => cfg.photoFromDataUrl('https://example.com/a.png'), /PNG, JPEG, WebP or GIF/);
  assert.throws(() => cfg.photoFromDataUrl(`data:image/jpeg;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`), /not really a JPEG/);
  assert.throws(() => cfg.photoFromDataUrl(`data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(300 * 1024)]).toString('base64')}`), /200 KB/);
});

// ---------- duplicate keys ----------
test('duplicate keys follow the rule: email counts other emails, phone counts every number, name needs a company', () => {
  const a = { id: 1, name: 'Ann Lee', email: 'ann@example.com', phone: '(859) 555-0100', company: 'Lee Roofing', extra_emails: '["alt@example.com"]', extra_phones: '[{"value":"859 555 0199"}]' };
  assert.deepEqual(keysOf(a, ['email']).sort(), ['email:alt@example.com', 'email:ann@example.com']);
  assert.deepEqual(keysOf(a, ['phone']).sort(), ['phone:8595550100', 'phone:8595550199']);
  assert.deepEqual(keysOf(a, ['name_company']), ['name:ann lee|lee roofing']);
  assert.deepEqual(keysOf(a, []), []);
  const b = { id: 2, name: 'A. Lee', email: 'alt@example.com', phone: '', company: '', extra_emails: null, extra_phones: null };
  assert.ok(keysOf(a, ['email']).some((k) => keysOf(b, ['email']).includes(k)), 'one contact\'s other email is another\'s main email');
});
