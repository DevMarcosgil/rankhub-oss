// test/field.import.test.js — Marcos exports each sheet tab as CSV (File > Download > CSV) and pastes it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { previewSheetImport, applySheetImport } = await import('../src/field/import.js');
const { parseCsv } = await import('../src/util/csv.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);
const YY = String(field.businessDay().yy).padStart(2, '0'); // Job ID year is Eastern time
async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId };
}
const master = [
  'Company,Status,Date Recieved,Job ID,Customer Name,Phone a,Address,Type,Repair Price,GP$,Sales Velocity',
  `CRR,Paid,7/20/2026,${YY}-76-Quillfeather,Tom Quillfeather,859-555-0101,1 Elm St,Repair,"$1,250.00",=B2-C2,12`,
  'CRR,,6/18/2026,2026-022,Ann Lee,,,,,,',
  'CRR,Needs Bid,9/28/2026,,No Id Person,,,,,,',
  `CRR,Paid,2/30/2026,${YY}-77-Bad,Bad Date,,,,,,`,
].join('\r\n');

test('csv parser handles quotes, commas and CRLF', () => {
  assert.deepEqual(parseCsv('a,b\r\n"1,5","say ""hi"""\r\n'), [['a', 'b'], ['1,5', 'say "hi"']]);
  assert.throws(() => parseCsv('a\n"open'), /unclosed/);
});

test('master list: preview writes nothing, apply imports, re-apply skips, numbering continues', async () => {
  const s = await scopeFor('a@example.com');
  const p = await previewSheetImport(s, { tab: 'master', csv: master });
  assert.deepEqual(p.counts, { create: 3, skip: 0, rejected: 1 });
  assert.deepEqual(p.ignored, ['GP$', 'Sales Velocity']);
  assert.match(p.rows.find(r => r.row === 4).error, /Job ID is blank/);
  assert.equal(p.rows.find(r => r.row === 5).disposition, 'create', 'a bad optional date no longer rejects the job');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_jobs')).n), 0, 'preview writes nothing');

  const a = await applySheetImport(s, { tab: 'master', csv: master });
  assert.equal(a.counts.create, 3);
  const tom = await one('SELECT * FROM field_jobs WHERE job_code=?', [`${YY}-76-Quillfeather`]);
  assert.equal(Number(tom.price_cents), 125000);
  assert.equal(tom.status, 'Paid');
  assert.equal(tom.updated_by, 'import');
  const ann = await one('SELECT * FROM field_jobs WHERE job_code=?', ['2026-022']);
  assert.equal(ann.status, 'Needs Bid', 'blank status with no completed date is Needs Bid');

  assert.deepEqual((await applySheetImport(s, { tab: 'master', csv: master })).counts, { create: 0, skip: 3, rejected: 1 });
  const next = await field.createJobTx(s, { customer_name: 'New Person' });
  assert.equal(next.job_code, `${YY}-78-Person`, 'new IDs continue after the highest imported number');
});

test('a missing required column refuses the whole file', async () => {
  const s = await scopeFor('a@example.com');
  await assert.rejects(previewSheetImport(s, { tab: 'master', csv: 'Company,Status\nCRR,Paid' }), /missing the column Job ID/);
  await assert.rejects(previewSheetImport(s, { tab: 'nope', csv: 'a\nb' }), /tab must be/);
});

test('costing and A/P rows attach to existing jobs only', async () => {
  const s = await scopeFor('a@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const costing = [
    'Job ID,Date,Actual Revenue,Actual Materials,Sub Labor,Employee Labor,Material List,GM%',
    `${YY}-76-Quillfeather,7/25/2026,"1,250.00",310.40,400,,2 sq shingles,=x`,
    `${YY}-99-Nobody,7/25/2026,100,,,,,`,
  ].join('\n');
  const c = await applySheetImport(s, { tab: 'costing', csv: costing });
  assert.deepEqual(c.counts, { create: 1, skip: 0, rejected: 1 });
  assert.match(c.rows.find(r => r.row === 3).error, /Unknown Job ID/);
  const ap = 'Invoice or Check #,Job ID,Supplier,Invoice Date,Amount Owed\nINV-9,' + `${YY}-76-Quillfeather` + ',ABC Supply,7/22/2026,310.40\n';
  assert.equal((await applySheetImport(s, { tab: 'ap', csv: ap })).counts.create, 1);
  const tom = await one('SELECT id FROM field_jobs WHERE job_code=?', [`${YY}-76-Quillfeather`]);
  const rec = await field.readJob(s, tom.id);
  assert.equal(rec.totals.revenue, 125000);
  assert.equal(rec.totals.spent, 71040);
  assert.equal(rec.ap.length, 1);
});

test('sheet dates in M/D/YYYY, M/D/YY and YYYY-MM-DD import; impossible dates are kept as text, the job still imports', async () => {
  const s = await scopeFor('a@example.com');
  const csv = [
    'Job ID,Customer Name,Date Recieved,Date Completed,Status',
    `${YY}-10-Aaa,Ann Aaa,7/4/2026,2026-08-01,Completed`,
    `${YY}-11-Bbb,Bob Bbb,7/5/26,,`,
    `${YY}-12-Ccc,Cat Ccc,2/30/2026,,Paid`,
    `${YY}-13-Ddd,Dan Ddd,13/1/2026,,Paid`,
    `${YY}-14-Eee,Eve Eee,July 4,,Paid`,
  ].join('\n');
  const r = await applySheetImport(s, { tab: 'master', csv });
  assert.deepEqual(r.counts, { create: 5, skip: 0, rejected: 0 });
  assert.ok([4, 5, 6].every(n => /1 value kept as text/.test(r.rows.find(x => x.row === n).note)));
  const iso = async code => (await one('SELECT date_received d, date_completed c, status FROM field_jobs WHERE job_code=?', [code]));
  const a = await iso(`${YY}-10-Aaa`); const b = await iso(`${YY}-11-Bbb`);
  assert.equal(new Date(a.d).toISOString().slice(0, 10), '2026-07-04');
  assert.equal(new Date(a.c).toISOString().slice(0, 10), '2026-08-01');
  assert.equal(new Date(b.d).toISOString().slice(0, 10), '2026-07-05');
  assert.equal(b.status, 'Needs Bid');
  assert.equal(a.status, 'Completed');
  const c = await one('SELECT date_received d FROM field_jobs WHERE job_code=?', [`${YY}-12-Ccc`]);
  assert.equal(c.d, null);
  const log = await q("SELECT said FROM field_log WHERE kind='note' AND source='import' ORDER BY id");
  assert.deepEqual(log.map(l => l.said), ['Imported value for Date Recieved: 2/30/2026', 'Imported value for Date Recieved: 13/1/2026', 'Imported value for Date Recieved: July 4']);
});

test('costing and A/P lines for an archived job are rejected, not written', async () => {
  const s = await scopeFor('a@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const tom = await one('SELECT id FROM field_jobs WHERE job_code=?', [`${YY}-76-Quillfeather`]);
  await field.archiveJob(s, { job_id: tom.id });
  const r = await applySheetImport(s, { tab: 'ap', csv: `Job ID,Supplier,Amount Owed
${YY}-76-Quillfeather,ABC Supply,5
` });
  assert.deepEqual(r.counts, { create: 0, skip: 0, rejected: 1, company_expense: 0 });
  assert.match(r.rows[0].error, /archived/);
});

test('imports are scoped to the caller project', async () => {
  const a = await scopeFor('a@example.com'); const b = await scopeFor('b@example.com');
  await applySheetImport(a, { tab: 'master', csv: master });
  const r = await applySheetImport(b, { tab: 'costing', csv: `Job ID,Actual Revenue
${YY}-76-Quillfeather,100
` });
  assert.match(r.rows[0].error, /Unknown Job ID/);
});

test('parseCsv: a bare quote inside a cell is literal by default and rejected with strictQuotes', () => {
  assert.deepEqual(parseCsv('a,b"c\n'), [['a', 'b"c']]);
  assert.throws(() => parseCsv('a,b"c\n', { strictQuotes: true }), /Malformed/);
  assert.throws(() => parseCsv('abc', { maxBytes: 2 }), /larger than/);
});

test('re-applying Job Costing skips lines already imported; identical lines match one-for-one', async () => {
  const s = await scopeFor('a@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const costing = [
    'Job ID,Date,Actual Revenue,Actual Materials,Sub Labor,Material List',
    `${YY}-76-Quillfeather,7/25/2026,,100,,tarp`,
    `${YY}-76-Quillfeather,7/25/2026,,100,,tarp`,
    `${YY}-76-Quillfeather,7/26/2026,500,,,`,
  ].join('\n');
  const count = async t => Number((await one(`SELECT COUNT(*) n FROM ${t}`)).n);
  const p1 = await previewSheetImport(s, { tab: 'costing', csv: costing });
  assert.deepEqual(p1.counts, { create: 3, skip: 0, rejected: 0 });
  assert.equal(await count('field_costs'), 0, 'preview writes nothing');
  assert.deepEqual((await applySheetImport(s, { tab: 'costing', csv: costing })).counts, { create: 3, skip: 0, rejected: 0 });
  assert.equal(await count('field_costs'), 3, 'two identical lines both import the first time');
  const p2 = await previewSheetImport(s, { tab: 'costing', csv: costing });
  const a2 = await applySheetImport(s, { tab: 'costing', csv: costing });
  assert.deepEqual(a2.counts, { create: 0, skip: 3, rejected: 0 });
  assert.deepEqual(p2.counts, a2.counts, 'preview matches apply');
  assert.ok(a2.rows.every(r => r.note === 'already imported'));
  assert.equal(await count('field_costs'), 3, 'second apply adds nothing');
  // one more identical line than before: only the extra one is new
  const more = costing + `\n${YY}-76-Quillfeather,7/25/2026,,100,,tarp`;
  assert.deepEqual((await applySheetImport(s, { tab: 'costing', csv: more })).counts, { create: 1, skip: 3, rejected: 0 });
  // a line typed in the app is not an imported line, so it does not hide an identical sheet row
  const tom = await one('SELECT id FROM field_jobs WHERE job_code=?', [`${YY}-76-Quillfeather`]);
  await field.addCost(s, { job_id: tom.id, cost_date: '2026-08-01', revenue: '42' });
  const app = `Job ID,Date,Actual Revenue\n${YY}-76-Quillfeather,8/1/2026,42\n`;
  assert.equal((await applySheetImport(s, { tab: 'costing', csv: app })).counts.create, 1);
});

test('re-applying A/P skips lines already imported; identical lines match one-for-one', async () => {
  const s = await scopeFor('a@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const ap = [
    'Invoice or Check #,Job ID,Supplier,Invoice Date,Amount Owed',
    `INV-1,${YY}-76-Quillfeather,ABC Supply,7/22/2026,310.40`,
    `INV-1,${YY}-76-Quillfeather,ABC Supply,7/22/2026,310.40`,
  ].join('\n');
  assert.deepEqual((await applySheetImport(s, { tab: 'ap', csv: ap })).counts, { create: 2, skip: 0, rejected: 0, company_expense: 0 });
  const again = await applySheetImport(s, { tab: 'ap', csv: ap });
  assert.deepEqual(again.counts, { create: 0, skip: 2, rejected: 0, company_expense: 0 });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_ap')).n), 2);
});

test('two overlapping applies of the same costing tab insert one set of lines', async () => {
  const s = await scopeFor('a@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const costing = [
    'Job ID,Date,Actual Revenue,Actual Materials',
    `${YY}-76-Quillfeather,7/25/2026,,100`,
    `${YY}-76-Quillfeather,7/25/2026,,100`,
    `${YY}-76-Quillfeather,7/26/2026,500,`,
  ].join('\n');
  const [a, b] = await Promise.all([applySheetImport(s, { tab: 'costing', csv: costing }), applySheetImport(s, { tab: 'costing', csv: costing })]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_costs')).n), 3);
  assert.equal(a.counts.create + b.counts.create, 3);
  assert.equal(a.counts.skip + b.counts.skip, 3);
});

test('a deadlocked row rethrows the original error even when the savepoint is already gone', async () => {
  const { rejectRow } = await import('../src/field/import.js');
  const gone = Object.assign(new Error('SAVEPOINT r does not exist'), { errno: 1305 });
  const lostSavepoint = { run: async () => { throw gone; } };
  const fine = { run: async () => ({}) };
  const deadlock = Object.assign(new Error('Deadlock found'), { errno: 1213 });
  await assert.rejects(rejectRow(lostSavepoint, deadlock), e => e === deadlock, 'retryTx must see 1213');
  await assert.rejects(rejectRow(fine, deadlock), e => e === deadlock);
  const bad = Object.assign(new Error('Amount must be a dollar amount'), { crm: true, statusCode: 400 });
  await rejectRow(fine, bad); // a bad cell only rejects its row
  await assert.rejects(rejectRow(lostSavepoint, bad), e => e === gone);
});

// ---- Customers tab ----
const people = (...lines) => ['Customer ID,Customer Name,Phone,Email,Addresses,Billing Company,First Job,Last Job,Jobs,Lifetime $,Notes', ...lines].join('\n');
const contactsOf = (s) => q('SELECT * FROM crm_contacts WHERE project_id=? ORDER BY id', [s.projectId]);

test('customers: preview writes nothing, apply creates contacts with phone, email, company and a note; derived columns are listed ignored', async () => {
  const s = await scopeFor('c1@example.com');
  const csv = people(
    'C-1,Rosemary Thistle,859-555-0101,Rose@Example.com,"1 Elm St | 2 Oak St",Thistle LLC,1/2/2026,3/4/2026,2,"$1,200",Prefers mornings',
    'C-2,Walter Fennimore,,,,,,,,,',
    ',,859-555-0188,,,,,,,,',
  );
  const p = await previewSheetImport(s, { tab: 'customers', csv });
  assert.deepEqual(p.counts, { create: 2, skip: 0, rejected: 1 });
  assert.deepEqual(p.ignored, ['Customer ID', 'Addresses', 'First Job', 'Last Job', 'Jobs', 'Lifetime $']);
  assert.match(p.rows.find(r => r.row === 4).error, /Customer Name is blank/);
  assert.equal((await contactsOf(s)).length, 0, 'preview writes nothing');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notes')).n), 0);

  const a = await applySheetImport(s, { tab: 'customers', csv });
  assert.deepEqual(a.counts, { create: 2, skip: 0, rejected: 1 });
  const [rose, walter] = await contactsOf(s);
  assert.equal(rose.name, 'Rosemary Thistle');
  assert.equal(rose.email, 'rose@example.com');
  assert.equal(rose.phone, '859-555-0101');
  assert.equal(rose.company, 'Thistle LLC');
  assert.equal(rose.source, 'field');
  assert.equal(walter.email, null);
  const notes = await q('SELECT * FROM crm_notes WHERE contact_id=?', [rose.id]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body, 'Prefers mornings');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notes WHERE contact_id=?', [walter.id])).n), 0, 'blank Notes writes no note');
});

test('customers: re-applying the same tab creates nothing and never modifies existing contacts', async () => {
  const s = await scopeFor('c2@example.com');
  const csv = people(',Rosemary Thistle,859-555-0101,rose@example.com,,Thistle LLC,,,,,Note one', ',Walter Fennimore,,,,,,,,,');
  await applySheetImport(s, { tab: 'customers', csv });
  await q("UPDATE crm_contacts SET company='Changed in CRM' WHERE name='Rosemary Thistle'");
  const again = await applySheetImport(s, { tab: 'customers', csv });
  assert.deepEqual(again.counts, { create: 0, skip: 2, rejected: 0 });
  assert.ok(again.rows.every(r => r.note === 'already a customer'));
  assert.equal((await contactsOf(s)).length, 2);
  assert.equal((await one("SELECT company FROM crm_contacts WHERE name='Rosemary Thistle'")).company, 'Changed in CRM');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notes')).n), 1);
});

test('customers: matches by email (any case), by phone digits in any format, and by name only when neither is given', async () => {
  const s = await scopeFor('c3@example.com');
  await applySheetImport(s, { tab: 'customers', csv: people(',Rosemary Thistle,859-555-0101,rose@example.com,,,,,,,', ',Walter Fennimore,,,,,,,,,') });
  const again = await applySheetImport(s, { tab: 'customers', csv: people(
    ',Someone Else,,ROSE@EXAMPLE.COM,,,,,,,',
    ',Rosie T,(859) 555-0101,,,,,,,,',
    ',Rosie T,859.555.0101,,,,,,,,',
    ',Rosie T,18595550101,,,,,,,,',
    ',Walter Fennimore,,,,,,,,,',
    ',Walter Fennimore,555,,,,,,,,',
    ',Brand New,859-555-0199,,,,,,,,',
  ) });
  // r11 BUG-027: a phone matches only with the same name, so the first "Rosie T" is a new person and the next two
  // match her by phone + name.
  assert.deepEqual(again.counts, { create: 2, skip: 5, rejected: 0 });
  assert.equal((await contactsOf(s)).length, 4);
});

test('customers: a duplicate inside one paste creates once and skips the rest', async () => {
  const s = await scopeFor('c4@example.com');
  const a = await applySheetImport(s, { tab: 'customers', csv: people(',Rosemary Thistle,,rose@example.com,,,,,,,', ',R Thistle,,Rose@Example.com,,,,,,,', ',Rosemary T,859-555-0101,,,,,,,,', ',Rosie,(859) 555-0101,,,,,,,,') });
  // r11 BUG-027: "Rosie" shares Rosemary T's phone under another name, so she is created (phone + name, never phone alone).
  assert.deepEqual(a.counts, { create: 3, skip: 1, rejected: 0 });
  assert.equal((await contactsOf(s)).length, 3);
  const p = await previewSheetImport(s, { tab: 'customers', csv: people(',New Name,,new@example.com,,,,,,,', ',Other,,new@example.com,,,,,,,') });
  assert.deepEqual(p.counts, { create: 1, skip: 1, rejected: 0 }, 'preview sees the same in-paste match');
});

test('customers: an email held only by an archived contact is rejected, a bad email is rejected, other rows still import', async () => {
  const s = await scopeFor('c5@example.com');
  await applySheetImport(s, { tab: 'customers', csv: people(',Old Customer,,old@example.com,,,,,,,') });
  await q("UPDATE crm_contacts SET archived_at=NOW() WHERE email='old@example.com'");
  const a = await applySheetImport(s, { tab: 'customers', csv: people(',Old Customer,,old@example.com,,,,,,,', ',Bad Mail,859-555-0100,not-an-email,,,,,,,', ',Good One,,good@example.com,,,,,,,') });
  assert.deepEqual(a.counts, { create: 1, skip: 0, rejected: 2 });
  assert.match(a.rows[0].error, /archived contact/);
  assert.match(a.rows[1].error, /valid email/);
  assert.equal(a.rows[2].disposition, 'create');
  assert.equal((await contactsOf(s)).length, 2, 'the archived contact is not touched and no duplicate is made');
  await q("UPDATE crm_contacts SET phone='859-555-0155' WHERE email='old@example.com'");
  const b = await applySheetImport(s, { tab: 'customers', csv: people(',Old Customer,,,,,,,,,', ',Someone,859-555-0155,,,,,,,,') });
  assert.deepEqual(b.counts, { create: 2, skip: 0, rejected: 0 }, 'archived contacts are not matched by name or phone');
});

test('customers: two overlapping applies create each contact once, and a later Master List job attaches to the imported customer', async () => {
  const s = await scopeFor('c6@example.com');
  const csv = people(',Rosemary Thistle,859-555-0101,rose@example.com,,,,,,,N', ',Walter Fennimore,,,,,,,,,', ',Paula Ames,859-555-0102,,,,,,,,');
  const [a, b] = await Promise.all([applySheetImport(s, { tab: 'customers', csv }), applySheetImport(s, { tab: 'customers', csv })]);
  assert.equal(a.counts.create + b.counts.create, 3);
  assert.equal(a.counts.skip + b.counts.skip, 3);
  assert.equal((await contactsOf(s)).length, 3);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notes')).n), 1);

  const before = await one("SELECT id FROM crm_contacts WHERE name='Walter Fennimore'");
  const m = ['Job ID,Customer Name,Status', `${YY}-80-Fennimore,Walter Fennimore,Sold`].join('\n');
  await applySheetImport(s, { tab: 'master', csv: m });
  const job = await one('SELECT contact_id FROM field_jobs WHERE job_code=?', [`${YY}-80-Fennimore`]);
  assert.equal(job.contact_id, before.id);
  assert.equal((await contactsOf(s)).length, 3, 'no duplicate contact');
});

// ---- Legacy historical rows ----
const jobOf = code => one('SELECT j.*, c.name AS cname, c.email AS cemail, c.phone AS cphone FROM field_jobs j JOIN crm_contacts c ON c.id=j.contact_id WHERE j.job_code=?', [code]);
const notesOf = async code => (await q("SELECT l.said FROM field_log l JOIN field_jobs j ON j.id=l.job_id WHERE j.job_code=? AND l.kind='note' ORDER BY l.id", [code])).map(r => r.said);
const fmt = d => new Date(d).toISOString().slice(0, 10);

test('master: blank Customer Name uses Company, then Unknown customer; same company shares one contact', async () => {
  const s = await scopeFor('l1@example.com');
  const csv = [
    'Company,Job ID,Customer Name',
    'Fakeco Holdings,26-1-A,',
    'Fakeco Holdings,26-2-B,',
    ',26-3-C,',
    ',26-4-D,Real Person',
  ].join('\n');
  const p = await previewSheetImport(s, { tab: 'master', csv });
  assert.deepEqual(p.counts, { create: 4, skip: 0, rejected: 0 });
  await applySheetImport(s, { tab: 'master', csv });
  assert.equal((await jobOf('26-1-A')).contact_id, (await jobOf('26-2-B')).contact_id);
  assert.equal((await jobOf('26-1-A')).cname, 'Fakeco Holdings');
  assert.equal((await jobOf('26-3-C')).cname, 'Unknown customer (Job 26-3-C)');
  assert.equal((await jobOf('26-4-D')).cname, 'Real Person');
  assert.equal((await contactsOf(s)).length, 3);
});

test('master: legacy Job IDs are kept as written, over 40 chars rejects, duplicates skip, numbering moves past them', async () => {
  const s = await scopeFor('l2@example.com');
  const long = `${YY}-50-${'x'.repeat(40 - 6)}x`;
  assert.equal(long.length, 41);
  const csv = ['Job ID,Customer Name', `20${YY}-001-Fakename,A One`, ` ${YY}-41- Faux Name ,B Two`, `${YY}-85-fakename,C Three`, `${long},D Four`, `${YY}-85-FAKENAME,E Five`].join('\n');
  const p = await previewSheetImport(s, { tab: 'master', csv });
  const a = await applySheetImport(s, { tab: 'master', csv });
  assert.deepEqual(a.counts, { create: 3, skip: 1, rejected: 1 });
  assert.deepEqual(p.counts, a.counts, 'preview matches apply');
  assert.match(a.rows.find(r => r.row === 5).error, /too long/);
  for (const c of [`20${YY}-001-Fakename`, `${YY}-41- Faux Name`, `${YY}-85-fakename`]) assert.ok(await jobOf(c), c);
  assert.deepEqual((await applySheetImport(s, { tab: 'master', csv })).counts, { create: 0, skip: 4, rejected: 1 });
  assert.equal((await field.createJobTx(s, { customer_name: 'Next Person' })).job_code, `${YY}-86-Person`);
});

test('bumpSeq reads spaced legacy IDs: after "YY-41- Name" the next auto ID is YY-42', async () => {
  const s = await scopeFor('l3@example.com');
  await applySheetImport(s, { tab: 'master', csv: `Job ID,Customer Name\n${YY}-41- Faux Name,Faux Name` });
  assert.equal((await field.createJobTx(s, { customer_name: 'Next Person' })).job_code, `${YY}-42-Person`);
});

test('app-typed Job IDs keep the strict pattern, even when the body claims source import', async () => {
  const s = await scopeFor('l4@example.com');
  await assert.rejects(field.createJobTx(s, { job_code: 'free text id', customer_name: 'Some One' }), /must look like/);
  await assert.rejects(field.createJobTx(s, { job_code: 'free text id', customer_name: 'Some One', source: 'import' }), /must look like/);
});

test('master: bad Squares, Price, dates and Email leave the field empty and write ONE job note with the originals', async () => {
  const s = await scopeFor('l5@example.com');
  const csv = ['Job ID,Customer Name,Squares,Repair Price,Sales Date,Date Recieved,Email,Repair Description',
    '26-60-Fake,Fay Fake,about 30,1.500,2/30/2026,7/4/2026,not-an-email,Fix flashing',
    '26-61-Fine,Fin Fine,30,"$1,000",,,fin@example.com,'].join('\n');
  const p = await previewSheetImport(s, { tab: 'master', csv });
  assert.deepEqual(p.counts, { create: 2, skip: 0, rejected: 0 });
  assert.equal(p.rows[0].note, '4 values kept as text in the Job Log');
  assert.equal(p.rows[1].note, undefined);
  await applySheetImport(s, { tab: 'master', csv });
  const j = await jobOf('26-60-Fake');
  assert.equal(j.squares, null); assert.equal(j.price_cents, null); assert.equal(j.date_sales, null);
  assert.equal(j.cemail, null);
  assert.equal(fmt(j.date_received), '2026-07-04');
  assert.equal(j.description, 'Fix flashing');
  assert.deepEqual(await notesOf('26-60-Fake'), ['Imported value for Squares: about 30; Imported value for Repair Price: 1.500; Imported value for Sales Date: 2/30/2026; Imported value for Email: not-an-email']);
  const f = await jobOf('26-61-Fine');
  assert.equal(Number(f.price_cents), 100000); assert.equal(f.cemail, 'fin@example.com');
  assert.deepEqual(await notesOf('26-61-Fine'), []);
});

test('master: status maps case-insensitively; blank/unknown follow the Completed-date rule and unknown keeps its text', async () => {
  const s = await scopeFor('l6@example.com');
  const csv = ['Job ID,Customer Name,Status,Date Completed',
    '26-70-A,Al A,paid,', '26-71-B,Bo B,,7/1/2026', '26-72-C,Cy C,,', '26-73-D,Di D,Done-ish,', '26-74-E,Ed E,Done-ish,7/2/2026', '26-75-F,Flo F,IN PROGRESS,'].join('\n');
  await applySheetImport(s, { tab: 'master', csv });
  const st = async c => (await jobOf(c)).status;
  assert.equal(await st('26-70-A'), 'Paid');
  assert.equal(await st('26-71-B'), 'Completed');
  assert.equal(await st('26-72-C'), 'Needs Bid');
  assert.equal(await st('26-73-D'), 'Needs Bid');
  assert.equal(await st('26-74-E'), 'Completed');
  assert.equal(await st('26-75-F'), 'In Progress');
  assert.deepEqual(await notesOf('26-73-D'), ['Imported value for Status: Done-ish']);
  assert.deepEqual(await notesOf('26-72-C'), []);
});

test('customers: a phone the CRM refuses keeps plausible digits, a garbage phone is emptied, the original goes in a CRM note', async () => {
  const s = await scopeFor('l7@example.com');
  const longPhone = '859-555-0101 call after five in the evening or text me';
  const junk = 'call me maybe please do call me maybe please do';
  const csv = people(`,Long Phone,${longPhone},,,,,,,,Likes email`, `,Junk Phone,${junk},,,,,,,,`, ',Fine Phone,859-555-0188,,,,,,,,');
  const p = await previewSheetImport(s, { tab: 'customers', csv });
  assert.deepEqual(p.counts, { create: 3, skip: 0, rejected: 0 });
  await applySheetImport(s, { tab: 'customers', csv });
  const [lp, jp, fp] = await contactsOf(s);
  assert.equal(lp.phone, '8595550101'); assert.equal(jp.phone, ''); assert.equal(fp.phone, '859-555-0188');
  assert.deepEqual((await q('SELECT body FROM crm_notes WHERE contact_id=?', [lp.id])).map(n => n.body), [`Likes email\nImported value for Phone: ${longPhone}`]);
  assert.deepEqual((await q('SELECT body FROM crm_notes WHERE contact_id=?', [jp.id])).map(n => n.body), [`Imported value for Phone: ${junk}`]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notes WHERE contact_id=?', [fp.id])).n), 0);
});

test('costing and A/P find legacy jobs by trimmed case-insensitive ID, then by whitespace-stripped ID when unique; junk rows stay out', async () => {
  const s = await scopeFor('l8@example.com');
  await applySheetImport(s, { tab: 'master', csv: 'Job ID,Customer Name\n26-41- Faux Name,Faux Name\n26-90- Twin,T One\n26-90-  twin,T Two\n26-91-Solo,S One' });
  const costing = ['Job ID,Date,Actual Revenue',
    '26-41-FauxName,7/1/2026,100', ' 26-91-SOLO ,7/1/2026,200', '26-90-Twin,7/1/2026,300', '26-90-twin,7/1/2026,400', 'Total Profit,,500', '"$1,200.00",,5', 'Sub Contractor,,6', ',,7'].join('\n');
  const p = await previewSheetImport(s, { tab: 'costing', csv: costing });
  const a = await applySheetImport(s, { tab: 'costing', csv: costing });
  assert.deepEqual(a.counts, { create: 2, skip: 0, rejected: 6 });
  assert.deepEqual(p.counts, a.counts, 'preview matches apply');
  const cj = async c => Number((await one('SELECT COUNT(*) n FROM field_costs x JOIN field_jobs j ON j.id=x.job_id WHERE j.job_code=?', [c])).n);
  assert.equal(await cj('26-41- Faux Name'), 1);
  assert.equal(await cj('26-91-Solo'), 1);
  assert.match(a.rows.find(r => r.row === 6).error, /Unknown Job ID/);
  assert.match(a.rows.find(r => r.row === 9).error, /Job ID is blank/);
  const ap = await applySheetImport(s, { tab: 'ap', csv: 'Job ID,Supplier,Amount Owed\n26-41-fauxname,ABC Supply,10' });
  assert.equal(ap.counts.create, 1);
  assert.equal((await applySheetImport(s, { tab: 'costing', csv: costing })).counts.create, 0, 're-apply is idempotent');
});

// ---- Fix round 1 ----
test('master: rows whose Job ID does not start like a job number are rejected as not job rows; real legacy forms still import', async () => {
  const s = await scopeFor('f1@example.com');
  const csv = ['Job ID,Customer Name', 'Total Profit,', 'Notes,Some Note', '"$1,200",', '2026-022,Old One', '26-85-name,Nm', ` ${YY}-41- Faux Name,Fx`].join('\n');
  const p = await previewSheetImport(s, { tab: 'master', csv });
  const a = await applySheetImport(s, { tab: 'master', csv });
  assert.deepEqual(a.counts, { create: 3, skip: 0, rejected: 3 });
  assert.deepEqual(p.counts, a.counts);
  for (const n of [2, 3, 4]) assert.match(a.rows.find(r => r.row === n).error, /Not a job row/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_jobs')).n), 3);
});

test('master: unknown Type becomes blank with a note; over-long text still rejects; duplicate and Cancelled handled', async () => {
  const s = await scopeFor('f2@example.com');
  const csv = ['Job ID,Customer Name,Type,Status,Address', '26-30-A,Ann A,roofing,Cancelled,', '26-31-B,Bo B,repair,CANCELED,', `26-32-C,Cy C,,,${'x'.repeat(300)}`, '26-30-A,Ann A,,,'].join('\n');
  const a = await applySheetImport(s, { tab: 'master', csv });
  assert.deepEqual(a.counts, { create: 2, skip: 1, rejected: 1 });
  const j = await jobOf('26-30-A');
  assert.equal(j.type, ''); assert.equal(j.status, 'Canceled');
  assert.deepEqual(await notesOf('26-30-A'), ['Imported value for Type: roofing']);
  assert.equal((await jobOf('26-31-B')).type, 'Repair'); assert.equal((await jobOf('26-31-B')).status, 'Canceled');
  assert.match(a.rows.find(r => r.row === 4).error, /too long/);
  assert.equal(a.rows.find(r => r.row === 5).note, 'duplicate Job ID');
  assert.equal((await applySheetImport(s, { tab: 'master', csv })).counts.skip, 3);
});

// ---- Company expenses (A/P rows tied to no job) ----
const apCsv = rows => ['Invoice or Check #,Job ID,Supplier,Invoice Date,Amount Owed', ...rows].join('\n');
test('A/P: unknown and blank Job IDs become company expenses; job totals, board value and per-job lines do not change', async () => {
  const s = await scopeFor('ce1@example.com');
  await applySheetImport(s, { tab: 'master', csv: master });
  const tom = await one('SELECT id FROM field_jobs WHERE job_code=?', [`${YY}-76-Quillfeather`]);
  await applySheetImport(s, { tab: 'costing', csv: `Job ID,Date,Actual Revenue,Actual Materials\n${YY}-76-Quillfeather,7/25/2026,1250,310.40\n` });
  const before = await field.readJob(s, tom.id);
  const boardValue = async () => (await field.listJobs(s)).reduce((acc, j) => acc + Number(j.price_cents || 0), 0);
  const boardBefore = await boardValue();
  const csv = apCsv([
    `INV-1,${YY}-76-Quillfeather,ABC Supply,7/22/2026,100`, // row 2: a real job line
    'CHK-7,Sub Contractor,Ridge Crew LLC,7/23/2026,"1,200.00"', // row 3: a payee name in the Job ID column
    ',admin,,8/1/2026,45.10', // row 4: no supplier, so the Job ID cell becomes the supplier
    'CHK-8,,Office Depot,8/2/2026,19.99', // row 5: blank Job ID
    `,${YY}-99-Nobody,,8/3/2026,7`, // row 6: looks like a job number but no such job, no supplier
    `,${YY}-76-Quillfeather,,8/4/2026,8`, // row 7: a real job, no supplier
    'INV-X,,,,', // row 8: only an invoice number: no supplier, date or amount
    'CHK-9,Some Worker,,,', // row 9: no supplier, date or amount
  ]);
  const p = await previewSheetImport(s, { tab: 'ap', csv });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_company_expenses')).n), 0, 'preview writes nothing');
  const a = await applySheetImport(s, { tab: 'ap', csv });
  assert.deepEqual(a.counts, { create: 2, skip: 0, rejected: 2, company_expense: 4 });
  assert.deepEqual(p.counts, a.counts, 'preview matches apply');
  const at = n => a.rows.find(r => r.row === n);
  assert.equal(at(3).disposition, 'company expense');
  assert.equal(at(3).note, 'Job ID cell kept as payee');
  assert.equal(at(4).note, 'Job ID cell kept as payee; supplier set to the Job ID cell');
  assert.equal(at(5).disposition, 'company expense');
  assert.equal(at(5).note, 'Job ID is blank');
  assert.match(at(6).note, /^No job .*; kept as payee; supplier set to Unknown supplier$/);
  assert.equal(at(7).disposition, 'create');
  assert.match(at(8).error, /Blank row/);
  assert.match(at(9).error, /Blank row/);

  const ex = await q('SELECT invoice_no, supplier, payee, invoice_date, amount_cents, source FROM field_company_expenses ORDER BY id');
  assert.deepEqual(ex.map(e => [e.invoice_no, e.supplier, e.payee, field.fmtDate(e.invoice_date), e.amount_cents == null ? null : Number(e.amount_cents), e.source]), [
    ['CHK-7', 'Ridge Crew LLC', 'Sub Contractor', '2026-07-23', 120000, 'import'],
    ['', 'admin', 'admin', '2026-08-01', 4510, 'import'],
    ['CHK-8', 'Office Depot', '', '2026-08-02', 1999, 'import'],
    ['', 'Unknown supplier', `${YY}-99-Nobody`, '2026-08-03', 700, 'import'],
  ]);
  const ap = await q('SELECT supplier, amount_cents FROM field_ap WHERE job_id=? ORDER BY id', [tom.id]);
  assert.deepEqual(ap.map(r => [r.supplier, Number(r.amount_cents)]), [['ABC Supply', 10000], ['Unknown supplier', 800]], 'a matched row with no supplier gets Unknown supplier');

  const after = await field.readJob(s, tom.id);
  const { money: moneyAfter, ...restAfter } = after.totals; const { money: moneyBefore, ...restBefore } = before.totals;
  assert.deepEqual(restAfter, restBefore, 'job totals unchanged by company expenses');
  // BUG-010: the job's money now counts A/P bills on the job (as Job Profit does): only the two matched rows, never a company expense.
  assert.equal(moneyAfter.ap_cents - moneyBefore.ap_cents, 10000 + 800, 'only the matched A/P rows reach the job');
  assert.equal(moneyAfter.total_cost_cents - moneyBefore.total_cost_cents, 10800);
  assert.equal(await boardValue(), boardBefore, 'board value unchanged');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_ap')).n), 2, 'no company expense lands in field_ap');
  const list = await field.listCompanyExpenses(s);
  assert.equal(list.count, 4);
  assert.equal(list.total_cents, 120000 + 4510 + 1999 + 700);
});

test('A/P: a company expense with a supplier but no amount imports with a blank amount; a bad amount still rejects', async () => {
  const s = await scopeFor('ce5@example.com');
  const r = await applySheetImport(s, { tab: 'ap', csv: apCsv([',admin,Office Depot,8/1/2026,', ',admin,Office Depot,8/1/2026,about 5']) });
  assert.deepEqual(r.counts, { create: 0, skip: 0, rejected: 1, company_expense: 1 });
  assert.match(r.rows[1].error, /dollar amount/);
  const list = await field.listCompanyExpenses(s);
  assert.equal(list.rows[0].amount_cents, null);
  assert.equal(list.total_cents, 0);
});

test('A/P: re-pasting company expenses is idempotent and identical rows match one-for-one', async () => {
  const s = await scopeFor('ce2@example.com');
  const csv = apCsv([',admin,,8/1/2026,45.10', ',admin,,8/1/2026,45.10', 'CHK-8,,Office Depot,8/2/2026,19.99', ',Pat Worker,Pat Worker,,250']);
  assert.deepEqual((await applySheetImport(s, { tab: 'ap', csv })).counts, { create: 0, skip: 0, rejected: 0, company_expense: 4 });
  const p = await previewSheetImport(s, { tab: 'ap', csv });
  const again = await applySheetImport(s, { tab: 'ap', csv });
  assert.deepEqual(again.counts, { create: 0, skip: 4, rejected: 0, company_expense: 0 });
  assert.deepEqual(p.counts, again.counts, 'preview matches apply');
  assert.ok(again.rows.every(r => r.note === 'already imported (company expense)'));
  const more = `${csv}\n,admin,,8/1/2026,45.10`;
  assert.deepEqual((await applySheetImport(s, { tab: 'ap', csv: more })).counts, { create: 0, skip: 4, rejected: 0, company_expense: 1 });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_company_expenses')).n), 5);
  // an app-entered company expense is not an imported one, so it does not hide an identical sheet row
  await field.retryTx(db => field.insertCompanyExpense(db, s, { supplier: 'Office Depot', invoice_no: 'CHK-10', invoice_date: '2026-08-09', amount: '5' }));
  assert.equal((await applySheetImport(s, { tab: 'ap', csv: apCsv(['CHK-10,,Office Depot,8/9/2026,5']) })).counts.company_expense, 1);
  // scoped to the project: another project's identical paste imports its own copy
  const other = await scopeFor('ce3@example.com');
  assert.equal((await applySheetImport(other, { tab: 'ap', csv })).counts.company_expense, 4);
  assert.equal((await field.listCompanyExpenses(other)).count, 4);
  assert.equal((await field.listCompanyExpenses(s)).count, 7, '5 imported + 1 typed in the app + its sheet copy');
});

test('A/P: two overlapping applies insert one set of company expenses', async () => {
  const s = await scopeFor('ce4@example.com');
  const csv = apCsv([',admin,,8/1/2026,45.10', ',admin,,8/1/2026,45.10', 'CHK-8,,Office Depot,8/2/2026,19.99']);
  const [a, b] = await Promise.all([applySheetImport(s, { tab: 'ap', csv }), applySheetImport(s, { tab: 'ap', csv })]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_company_expenses')).n), 3);
  assert.equal(a.counts.company_expense + b.counts.company_expense, 3);
  assert.equal(a.counts.skip + b.counts.skip, 3);
});

test('migration 086 creates field_company_expenses with a nullable amount and no job column', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_company_expenses'");
  const byName = Object.fromEntries(cols.map(r => [r.c, r.n]));
  assert.equal(byName.amount_cents, 'YES');
  assert.equal(byName.supplier, 'NO');
  assert.ok('payee' in byName && 'source' in byName && 'invoice_date' in byName);
  assert.equal(byName.job_id, undefined, 'company expenses carry no job');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '086_field_company_expenses%'"));
});
