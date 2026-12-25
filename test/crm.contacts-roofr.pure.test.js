// test/crm.contacts-roofr.pure.test.js — lane F (2026-10-30): contact types, label or role, second email and phone,
// consent records, profile flags, grouped jobs, safe notes, lifetime value, list filter, Excel export. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity as tr } from '../src/i18n.js';
const r = await import('../src/crm/contact-rules.js');

test('RX-w2-17 / 18 system types are locked and a custom type cannot reuse them', () => {
  assert.deepEqual(r.SYSTEM_TYPES, ['Customer', 'Insurance', 'Supplier', 'Vendor', 'Crew lead']);
  assert.equal(r.customTypeName('  Tenant  ', []).name, 'Tenant');
  assert.match(r.customTypeName('customer', []).error, /already exists/);
  assert.match(r.customTypeName('Tenant', ['tenant']).error, /already exists/);
  assert.match(r.customTypeName('   ', []).error, /required/);
  assert.equal(r.isSystemType('crew LEAD'), true);
  assert.equal(r.resolveType('', []).type, 'Customer');
  assert.equal(r.resolveType('tenant', ['Tenant']).type, 'Tenant');
  assert.match(r.resolveType('Nope', []).error, /Unknown contact type/);
});

test('RX-w2-19 type-change restrictions name every reason', () => {
  assert.deepEqual(r.typeChangeBlockers('Customer', 'Customer', { has_invoices: true }), []);
  const b = r.typeChangeBlockers('Customer', 'Vendor', { is_primary_on_job: true, has_invoices: true, quickbooks_linked: true, is_cosigner: true });
  assert.equal(b.length, 4);
  assert.match(r.typeChangeBlockers('Supplier', 'Vendor', { is_supplier_record: true })[0], /supplier/);
  assert.match(r.typeChangeBlockers('Crew lead', 'Customer', { is_crew_record: true })[0], /crew lead/);
  assert.deepEqual(r.typeChangeBlockers('Vendor', 'Insurance', {}), []);
});

test('RX-w2-20 / 21 / 32 label or role, second email, extensions, crew lead needs an email', () => {
  const ok = r.validateProfile({ contact_type: 'Customer', label_role: ' Cosigner ', email2: 'Spouse@Example.com', phone_ext: '12-3', phone2: '859-555-0100', phone2_ext: 'x45' }, { email: 'a@example.com' });
  assert.deepEqual(ok.value, { contact_type: 'Customer', label_role: 'Cosigner', email2: 'spouse@example.com', phone_ext: '123', phone2: '859-555-0100', phone2_ext: '45' });
  assert.match(r.validateProfile({ email2: 'nope' }, {}).error, /not a valid/);
  assert.match(r.validateProfile({ contact_type: 'Crew lead' }, { email: '' }).error, /crew lead needs an email/);
  assert.ok(r.validateProfile({ contact_type: 'Crew lead' }, { email: 'c@example.com' }).value);
  assert.ok(r.validateProfile({ contact_type: 'Crew lead', email2: 'c2@example.com' }, { email: '' }).value, 'a second email also counts');
  assert.equal(r.validateProfile({ label_role: 'x'.repeat(200) }, {}).value.label_role.length, r.ROLE_MAX);
  assert.equal(r.phoneWithExt('859-555-0100', '12'), '859-555-0100 ext. 12');
  assert.equal(r.phoneWithExt('', '12'), '');
});

test('RX-w2-22 consent keeps who and where for each channel; newest record wins', () => {
  assert.match(r.consentEntry({ channel: 'fax', state: 'opted_in', source: 'staff', author: 1 }).error, /channel/);
  assert.match(r.consentEntry({ channel: 'sms', state: 'maybe', source: 'staff', author: 1 }).error, /State/);
  assert.match(r.consentEntry({ channel: 'sms', state: 'opted_in', source: 'staff', author: 0 }).error, /required/);
  assert.ok(r.consentEntry({ channel: 'sms2', state: 'opted_out', source: 'reply_stop', author: 4 }).value);
  const c = r.latestConsents([
    { id: 1, channel: 'sms', state: 'opted_in', source: 'form', author_name: 'Ava', created_at: '2026-10-01T10:00:00Z' },
    { id: 2, channel: 'sms', state: 'opted_out', source: 'reply_stop', author_name: 'System', created_at: '2026-10-02T10:00:00Z' },
    { id: 3, channel: 'email', state: 'opted_in', source: 'staff', author_name: 'Bo', created_at: '2026-10-03T10:00:00Z' },
  ]);
  assert.deepEqual([c.sms.state, c.sms.author, c.email.state, c.email2.state], ['opted_out', 'System', 'opted_in', 'not_recorded']);
  assert.equal(r.mayContact(c, 'sms'), false); assert.equal(r.mayContact(c, 'email'), true); assert.equal(r.mayContact(c, 'email2'), true);
});

test('RX-w2-30 profile flags', () => {
  assert.deepEqual(r.profileFlags({ jobs: [{ id: 1 }], invoices: 2, primaryJobIds: [1], cosigns: 0, quickbooks: false }),
    { has_jobs: true, has_invoices: true, is_primary_contact: true, is_proposal_cosigner: false, is_quickbooks_linked: false });
  assert.equal(Object.values(r.profileFlags()).some(Boolean), false);
});

test('RX-w2-28 jobs group into Active, Completed, Lost and Other with card counts', () => {
  const g = r.groupJobs([{ id: 1, status: 'Sold' }, { id: 2, status: 'Paid' }, { id: 3, status: 'Canceled' }, { id: 4, status: 'Custom' }, { id: 5, status: 'Needs Bid' }], { 1: { tasks: 2, proposals: 1 } });
  assert.deepEqual(g.map(x => [x.name, x.jobs.map(j => j.id)]), [['Active', [1, 5]], ['Completed', [2]], ['Lost', [3]], ['Other', [4]]]);
  assert.deepEqual(g[0].jobs[0].summary, { tasks: 2, reports: 0, proposals: 1 });
});

test('RX-w2-29 notes keep bold, italic, underline and https links; the rest is shown as text; 5000 cap', () => {
  const n = r.noteHtml('Call <b>Ava</b> <script>alert(1)</script> <a href="https://example.com/x">link</a> <a href="javascript:alert(1)">bad</a>');
  assert.match(n.html, /<b>Ava<\/b>/);
  assert.match(n.html, /&lt;script&gt;/);
  assert.match(n.html, /<a href="https:\/\/example.com\/x" rel="noopener noreferrer" target="_blank">link<\/a>/);
  assert.ok(!n.html.includes('<a href="javascript'), 'a javascript link is never an anchor');
  assert.equal(r.noteHtml('<b>unclosed').html, '<b>unclosed</b>');
  assert.equal(r.noteHtml('a'.repeat(5000)).length, 5000);
  assert.match(r.noteHtml('a'.repeat(5001)).error, /5000 characters/);
  assert.equal(r.noteHtml('<b>' + 'a'.repeat(5000) + '</b>').error, undefined, 'tags do not count toward the cap');
  assert.deepEqual(r.mentionedUsers('Ask @Ava Aster about it, not @Zed', [{ id: 1, name: 'Ava Aster' }, { id: 2, name: 'Bo Birch' }]), [1]);
});

test('RX-w2-24 lifetime value is null with nothing paid on record, never a made-up zero', () => {
  assert.deepEqual(r.lifetimeValue([{ paid_cents: 1000 }, { paid_cents: 250 }, { paid_cents: null }]), { cents: 1250, jobs: 2 });
  assert.deepEqual(r.lifetimeValue([]), { cents: null, jobs: 0 });
});

test('RX-w2-26 / 27 list filters by type and by name, email or phone digits; row actions link the latest job', () => {
  const cs = [
    { id: 1, name: 'Ava Aster', email: 'ava@example.com', phone: '(859) 555-0101', contact_type: 'Customer', latest_job_id: 9 },
    { id: 2, name: 'Bo Birch', email: 'bo@example.com', phone: '859-555-0202', contact_type: 'Supplier' },
    { id: 3, name: 'Cy Cedar', email: 'cy@example.com', phone: '', phone2: '606-555-0303', contact_type: null },
  ];
  assert.deepEqual(r.listRows(cs, { type: 'supplier' }).map(c => c.id), [2]);
  assert.deepEqual(r.listRows(cs, { type: 'Customer' }).map(c => c.id), [1, 3], 'no type counts as Customer');
  assert.deepEqual(r.listRows(cs, { search: '555-0101' }).map(c => c.id), [1]);
  assert.deepEqual(r.listRows(cs, { search: '6065550303' }).map(c => c.id), [3]);
  assert.deepEqual(r.listRows(cs, { search: 'BIRCH' }).map(c => c.id), [2]);
  assert.deepEqual(r.listRows(cs)[0].first_name, 'Ava');
  assert.equal(r.LIST_COLUMNS.length, 8);
  const a = r.rowActions(cs[0], '/crm/contacts?project=3');
  assert.deepEqual(a.map(x => x.label), ['View profile', 'View job', 'Edit']);
  assert.equal(a[1].href, '/field/job?project=3&job=9');
  assert.deepEqual(r.rowActions(cs[1], '/crm/contacts?project=3').map(x => x.label), ['View profile', 'Edit']);
});

test('RX-w2-25 export: CSV and Excel XML, formulas guarded, every cell a string', () => {
  const cs = [{ id: 1, name: '=HYPERLINK("x") Ava', email: 'ava@example.com', phone: '859', phone_ext: '12', contact_type: 'Vendor', created_at: new Date('2026-10-01T00:00:00Z'), latest_job_code: 'J-1' }];
  const csv = r.exportCsv(cs);
  assert.match(csv.split('\r\n')[0], /^First name,Last name,Type,Label or role,Email/);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /859 ext\. 12/);
  const x = r.exportExcelXml(cs);
  assert.match(x, /^<\?xml/); assert.match(x, /ss:Type="String"/); assert.ok(!/ss:Type="Formula"/.test(x));
  assert.match(x, /'=HYPERLINK/);
  assert.match(x, /Vendor/);
});

test('RX-w2-17..30 the profile and By type partials render with real-shaped rows and escape text', async () => {
  const ejs = (await import('ejs')).default;
  const x = {
    canManage: true, noteMax: r.NOTE_MAX, consentChannels: r.CONSENT_CHANNELS, consentSources: r.CONSENT_SOURCES, listColumns: r.LIST_COLUMNS, rowActions: r.rowActions,
    profile: { contact_type: 'Customer', label_role: '<img src=x>', email2: '', phone_ext: '', phone2: '', phone2_ext: '', types: { system: r.SYSTEM_TYPES, custom: ['Tenant'] },
      flags: { has_jobs: true, has_invoices: false, is_primary_contact: true, is_proposal_cosigner: false }, lifetime: { cents: null, jobs: 0 },
      consents: r.latestConsents([{ id: 1, channel: 'sms', state: 'opted_out', source: 'reply_stop', author_name: 'Ava', created_at: '2026-10-02T10:00:00Z' }]) },
    jobGroups: r.groupJobs([{ id: 4, job_code: 'J-4', status: 'Sold', address: '1 Main St' }]),
    people: r.listRows([{ id: 1, name: 'Ava Aster', email: 'a@example.com', phone: '859', contact_type: 'Vendor', latest_job_id: 4, latest_job_code: 'J-4', created_at: new Date('2026-10-01') }]),
    peopleTypes: { system: r.SYSTEM_TYPES, custom: [] }, peopleFilter: { type: '', search: '' },
  };
  const locals = { tr, x, base: '/crm/contacts', pid: 3, hidden: '', c: { id: 1 }, fmt: v => String(v).slice(0, 10), fmtLocal: v => String(v) };
  const a = await ejs.renderFile(new URL('../views/partials/contact-profile.ejs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), locals);
  assert.match(a, /Opted out/); assert.match(a, /nothing paid on record/); assert.match(a, /&lt;img src=x&gt;/); assert.match(a, /Primary contact on a job/); assert.match(a, /Active \(1\)/);
  assert.ok(!a.includes('<img src=x>'));
  const b = await ejs.renderFile(new URL('../views/partials/contact-people.ejs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), locals);
  assert.match(b, /Export Excel/); assert.match(b, /View job/); assert.match(b, /Vendor/);
});
