// test/field.jn108.pure.test.js — no database. The report builder's whitelist and SQL shape, relative date ranges
// in America/New_York, the A/R aging buckets, and the zip / xlsx writers (migration 108).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const rb = await import('../src/field/report-builder.js');
const { zipBuffer, zipStream, zipEntries, crc32 } = await import('../src/util/zip.js');
const { xlsxBuffer, cellRef, sheetXml } = await import('../src/util/xlsx.js');

const scope = { workspaceId: 7, projectId: 9 };
const throws = (fn, re) => assert.throws(fn, e => { assert.equal(e.statusCode, 400, `expected a 400, got ${e.message}`); if (re) assert.match(e.message, re); return true; });

test('every record type has a whitelisted field map with defaults that exist', () => {
  for (const [key, t] of Object.entries(rb.RECORD_TYPES)) {
    assert.ok(t.fields.id?.hidden, `${key}: hidden id field`);
    for (const c of t.defaults.columns) assert.ok(t.fields[c], `${key}: default column ${c}`);
    assert.ok(t.fields[t.defaults.sort.field], `${key}: default sort`);
    for (const [k, f] of Object.entries(t.fields)) { assert.match(k, /^[a-z][a-z0-9_]*$/, `${key}.${k} key shape`); assert.ok(['text', 'enum', 'number', 'money', 'date', 'datetime', 'bool'].includes(f.type), `${key}.${k} type`); }
    const d = rb.normalizeDefinition({ record_type: key });
    assert.deepEqual(d.columns, t.defaults.columns);
    const q = rb.buildQuery(scope, d, { limit: 10 });
    assert.match(q.rows.sql, /^SELECT .* FROM .* WHERE \w+\.workspace_id=\? AND \w+\.project_id=\? .*ORDER BY .* LIMIT 10 OFFSET 0$/s);
    assert.deepEqual(q.rows.args.slice(0, 2), [7, 9], `${key}: scope is the first two bindings`);
  }
});

test('whitelist: unknown record types, fields, operators, buckets and aggregates are refused as 400s, never interpolated', () => {
  throws(() => rb.normalizeDefinition({ record_type: 'users' }), /Record type must be one of/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', columns: ['job_code', 'password_hash'] }), /not a field of Jobs/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', columns: ['j.id; DROP TABLE field_jobs'] }), /not a field/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'status', op: 'like', value: 'x' }] }), /Operator must be one of/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'status', op: 'gt', value: 'Sold' }] }), /cannot use/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'status', op: 'eq', value: 'Won' }] }), /Status must be one of/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'price_cents', op: 'eq', value: 'lots' }] }), /dollar amount/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'date_sales', op: 'range', value: 'last_fortnight' }] }), /Period must be one of/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', sort: { field: 'owner' } }), /Sort "owner"/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', group_by: { field: 'status', bucket: 'month' } }), /not a date/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', group_by: { field: 'date_sales', bucket: 'decade' } }), /Group bucket/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', aggregates: { status: 'sum' } }), /only count works/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', aggregates: { price_cents: 'median' } }), /Aggregate must be one of/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: Array.from({ length: 9 }, () => ({ field: 'status', op: 'not_empty' })) }), /At most 8 filters/);
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'status', op: 'in', value: '' }] }), /at least one value/);
  throws(() => rb.normalizeDefinition('{not json'), /Definition must be JSON/);
  throws(() => rb.metricQuery(scope, rb.normalizeDefinition({ record_type: 'jobs' }), 'status'), /cannot be summed/);
});

test('definition normalization: dollars become cents, dates become ISO, lists split, between pairs, sort and group_by canonical', () => {
  const d = rb.normalizeDefinition({
    record_type: 'jobs', columns: 'job_code, price_cents,status',
    filters: [{ field: 'price_cents', op: 'gt', value: '1,500.50' }, { field: 'status', op: 'in', value: 'Sold, Paid' }, { field: 'date_sales', op: 'between', value: '10/1/2026, 2026-10-31' }, { field: 'customer', op: 'contains', value: 'Oak' }, { field: 'sold', op: 'eq', value: '1' }, { field: 'received_cents', op: 'eq', value: 250 }],
    sort: { field: 'price_cents', dir: 'DESC' }, group_by: { field: 'date_sales', bucket: 'month' }, aggregates: { price_cents: 'sum', job_code: 'count', status: '' },
  });
  assert.deepEqual(d.columns, ['job_code', 'price_cents', 'status']);
  assert.deepEqual(d.filters.map(f => f.value), [150050, ['Sold', 'Paid'], ['2026-10-01', '2026-10-31'], 'Oak', true, 250]);
  assert.deepEqual(d.sort, { field: 'price_cents', dir: 'desc' });
  assert.deepEqual(d.group_by, { field: 'date_sales', bucket: 'month' });
  assert.deepEqual(d.aggregates, { price_cents: 'sum', job_code: 'count' });
  const q = rb.buildQuery(scope, d, { limit: 9999, offset: -4 });
  assert.equal(q.limit, 500, 'page size is capped'); assert.equal(q.offset, 0);
  assert.match(q.rows.sql, /j\.price_cents > \?/); assert.match(q.rows.sql, /j\.status IN \(\?,\?\)/); assert.match(q.rows.sql, /c\.name LIKE \?/); assert.match(q.rows.sql, /ORDER BY j\.price_cents DESC, j\.id ASC/);
  assert.deepEqual(q.rows.args, [7, 9, 150050, 'Sold', 'Paid', '2026-10-01', '2026-10-31', '%Oak%', 1, 250]);
  assert.match(q.summary.sql, /SUM\(j\.price_cents\) AS `sum__price_cents`, COUNT\(j\.job_code\) AS `count__job_code`/);
  assert.match(q.groups.sql, /DATE_FORMAT\(j\.date_sales, '%Y-%m'\) AS `group_key`.*GROUP BY `group_key`/s);
  // Escaping: a LIKE value never becomes a wildcard.
  const like = rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'contacts', filters: [{ field: 'name', op: 'contains', value: '100%_x' }] }));
  assert.equal(like.rows.args[2], '%100\\%\\_x%');
});

test('relative date ranges are Eastern calendar days (a late-UTC instant is still the Eastern day before)', () => {
  // 2026-03-05T02:30Z is 2026-03-04 21:30 in New York (EST). Thursday the 4th.
  const now = new Date('2026-03-05T02:30:00Z');
  assert.equal(rb.easternDate(now), '2026-03-04');
  assert.equal(rb.easternOffset(now), '-05:00');
  assert.equal(rb.easternOffset(new Date('2026-07-01T12:00:00Z')), '-04:00');
  const r = n => rb.relativeRange(n, now);
  assert.deepEqual(r('today'), { from: '2026-03-04', to: '2026-03-04' });
  assert.deepEqual(r('yesterday'), { from: '2026-03-03', to: '2026-03-03' });
  assert.deepEqual(r('this_week'), { from: '2026-03-02', to: '2026-03-08' }, 'Monday to Sunday');
  assert.deepEqual(r('last_week'), { from: '2026-02-23', to: '2026-03-01' });
  assert.deepEqual(r('last_7'), { from: '2026-02-26', to: '2026-03-04' });
  assert.deepEqual(r('last_30'), { from: '2026-02-03', to: '2026-03-04' });
  assert.deepEqual(r('this_month'), { from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(r('last_month'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(r('this_quarter'), { from: '2026-01-01', to: '2026-03-31' });
  assert.deepEqual(r('ytd'), { from: '2026-01-01', to: '2026-03-04' });
  assert.deepEqual(r('last_year'), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(r('last_12_months'), { from: '2025-04-01', to: '2026-03-04' });
  assert.deepEqual(r('last_24_months'), { from: '2024-04-01', to: '2026-03-04' });
  assert.throws(() => rb.relativeRange('next_week'), /Period must be one of/);
  // A DATE column compares as days; a DATETIME column by the Eastern day's UTC instants (EST: 05:00Z).
  const q = rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'jobs', filters: [{ field: 'date_sales', op: 'range', value: 'today' }, { field: 'created_at', op: 'range', value: 'today' }] }), { now });
  assert.match(q.rows.sql, /j\.date_sales >= \? AND j\.date_sales <= \?/); assert.match(q.rows.sql, /j\.created_at >= \? AND j\.created_at < \?/);
  assert.deepEqual(q.rows.args.slice(2, 4), ['2026-03-04', '2026-03-04']);
  assert.deepEqual(q.rows.args.slice(4).map(d => d.toISOString()), ['2026-03-04T05:00:00.000Z', '2026-03-05T05:00:00.000Z']);
  // Grouping a DATETIME by month applies the Eastern offset at `now`.
  const g = rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'jobs', group_by: { field: 'created_at', bucket: 'week' } }), { now });
  assert.match(g.groups.sql, /CONVERT_TZ\(j\.created_at, '\+00:00', '-05:00'\)/);
  assert.match(g.groups.sql, /INTERVAL WEEKDAY/);
});

test('days_in_status reads status_changed_at only when the column exists (information_schema caps)', () => {
  const d = rb.normalizeDefinition({ record_type: 'jobs', columns: ['job_code', 'days_in_status'] });
  assert.match(rb.buildQuery(scope, d, { caps: {} }).rows.sql, /DATEDIFF\(CURDATE\(\), DATE\(j\.updated_at\)\)/);
  assert.match(rb.buildQuery(scope, d, { caps: { status_changed_at: true } }).rows.sql, /COALESCE\(j\.status_changed_at, j\.updated_at\)/);
});

test('A/R aging buckets: 0-30 / 31-60 / 61-90 / 90+, current balances count as 0-30', () => {
  assert.deepEqual([-5, 0, 30, 31, 60, 61, 90, 91, 400, null, 'x'].map(rb.agingBucket), ['0-30', '0-30', '0-30', '31-60', '31-60', '61-90', '61-90', '90+', '90+', '0-30', '0-30']);
  assert.deepEqual(rb.RECORD_TYPES.ar.fields.aging.values, rb.AGING_BUCKETS);
  const q = rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'ar', filters: [{ field: 'aging', op: 'eq', value: '90+' }], group_by: { field: 'aging' }, aggregates: { balance_cents: 'sum' } }));
  assert.match(q.groups.sql, /CASE WHEN DATEDIFF\(UTC_DATE\(\), COALESCE\(r\.due_date, r\.invoice_date\)\) <= 30 THEN '0-30'/);
  assert.equal(q.groups.args[2], '90+');
});

test('zip writer: central directory, local headers, CRC and deflate round-trip; bad names refused', async () => {
  const big = Buffer.from('row,value\n'.repeat(500));
  const buf = zipBuffer([{ name: 'a/first.csv', data: 'id,name\r\n1,x\r\n' }, { name: 'second.txt', data: big }, { name: 'empty.txt', data: '' }]);
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'starts with a local file header');
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'ends with the end-of-central-directory record');
  const entries = zipEntries(buf);
  assert.deepEqual(entries.map(e => e.name), ['a/first.csv', 'second.txt', 'empty.txt']);
  assert.equal(entries[0].data.toString(), 'id,name\r\n1,x\r\n');
  assert.equal(entries[1].method, 8, 'repetitive data is deflated'); assert.equal(entries[1].size, big.length);
  assert.ok(entries[1].data.equals(big), 'inflates back to the original');
  assert.equal(entries[1].crc, crc32(big));
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926, 'CRC-32 check value');
  assert.equal(entries[2].size, 0);
  assert.throws(() => zipBuffer([{ name: '../etc/passwd', data: 'x' }]), /Invalid zip entry name/);
  assert.throws(() => zipBuffer([{ name: '/abs', data: 'x' }]), /Invalid zip entry name/);
  // Streaming form produces the same archive from an async source.
  async function* source() { yield { name: 'a/first.csv', data: 'id,name\r\n1,x\r\n' }; yield { name: 'second.txt', data: big }; yield { name: 'empty.txt', data: '' }; }
  const chunks = []; for await (const c of zipStream(source(), { when: new Date(2026, 9, 4, 12, 0, 0) })) chunks.push(c);
  const streamed = Buffer.concat(chunks);
  assert.deepEqual(zipEntries(streamed).map(e => [e.name, e.size, e.crc]), entries.map(e => [e.name, e.size, e.crc]));
  assert.ok(zipEntries(streamed)[1].data.equals(big), 'streamed entry inflates back to the original');
  // The deflated body is raw deflate (no zlib header): inflateRawSync must accept it as is.
  const second = zipEntries(streamed)[1];
  const localAt = streamed.indexOf(Buffer.from('second.txt')) - 30;
  assert.equal(streamed.readUInt32LE(localAt), 0x04034b50);
  const dataAt = localAt + 30 + streamed.readUInt16LE(localAt + 26);
  assert.ok(zlib.inflateRawSync(streamed.subarray(dataAt, dataAt + streamed.readUInt32LE(localAt + 18))).equals(big));
  assert.equal(second.method, 8);
});

test('xlsx writer: the five OOXML parts, one sheet per table, money as dollars, strings escaped', () => {
  const buf = xlsxBuffer([
    { name: 'Jobs', columns: [{ key: 'job_code', label: 'Job ID' }, { key: 'price_cents', label: 'Price', kind: 'money' }, { key: 'n', label: 'N', kind: 'number' }], rows: [{ job_code: '26-01-Oak <b>', price_cents: 150050, n: 3 }, { job_code: 'x', price_cents: null, n: 0 }] },
    { name: 'Bad/Name:With*Chars?', columns: [{ key: 'a', label: 'A' }], rows: [] },
  ]);
  const names = zipEntries(buf).map(e => e.name);
  assert.deepEqual(names, ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']);
  const part = n => zipEntries(buf).find(e => e.name === n).data.toString();
  assert.match(part('xl/workbook.xml'), /<sheet name="Jobs" sheetId="1" r:id="rId1"\/><sheet name="Bad Name With Chars " sheetId="2"/);
  const s1 = part('xl/worksheets/sheet1.xml');
  assert.match(s1, /<c r="A1" t="inlineStr"><is><t xml:space="preserve">Job ID<\/t><\/is><\/c>/);
  assert.match(s1, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">26-01-Oak &lt;b&gt;<\/t><\/is><\/c><c r="B2"><v>1500.5<\/v><\/c><c r="C2"><v>3<\/v><\/c>/);
  assert.match(s1, /<row r="3"><c r="A3" t="inlineStr">.*<c r="C3"><v>0<\/v><\/c><\/row>/, 'a null money cell is skipped, a zero number is written');
  assert.match(part('[Content_Types].xml'), /sheet2\.xml/);
  assert.deepEqual([cellRef(0, 0), cellRef(25, 1), cellRef(26, 2), cellRef(701, 0)], ['A1', 'Z2', 'AA3', 'ZZ1']);
  assert.match(sheetXml({ columns: [{ key: 'd' }], rows: [{ d: new Date('2026-10-04T12:34:56Z') }] }), /2026-10-04 12:34:56/);
});

test('095 extras: trashed jobs excluded when deleted_at exists; labels and custom fields join the whitelist by integer id only', () => {
  const on = { deleted_at: true };
  for (const k of ['jobs', 'ar', 'costs', 'time_entries', 'commissions']) assert.match(rb.buildQuery(scope, rb.normalizeDefinition({ record_type: k }), { caps: on }).rows.sql, /AND j\.deleted_at IS NULL/, k);
  assert.match(rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'log' }), { caps: on }).rows.sql, /\(j\.id IS NULL OR j\.deleted_at IS NULL\)/);
  assert.match(rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'contacts' }), { caps: on }).rows.sql, /j\.archived_at IS NULL AND j\.deleted_at IS NULL/);
  assert.doesNotMatch(rb.buildQuery(scope, rb.normalizeDefinition({ record_type: 'jobs' }), { caps: {} }).rows.sql, /deleted_at/, 'main without 095: no reference to the column');
  const extra = { jobs: rb.jobExtras({ labels: true, customFields: [{ id: 12, name: 'Roof pitch', kind: 'number' }, { id: '3; DROP', name: 'x', kind: 'text' }, { id: 4, name: 'HOA', kind: 'checkbox' }] }) };
  assert.deepEqual(Object.keys(extra.jobs), ['labels', 'cf_12', 'cf_4'], 'a non-integer id is dropped');
  const c = { extra };
  throws(() => rb.normalizeDefinition({ record_type: 'jobs', columns: ['cf_12'] }), /not a field of Jobs/);
  const d = rb.normalizeDefinition({ record_type: 'jobs', columns: ['job_code', 'labels', 'cf_12'], filters: [{ field: 'labels', op: 'contains', value: 'Storm' }, { field: 'cf_12', op: 'gt', value: '6' }, { field: 'cf_4', op: 'eq', value: '1' }], aggregates: { cf_12: 'avg' } }, c);
  const sql = rb.buildQuery(scope, d, { caps: c }).rows.sql;
  assert.match(sql, /GROUP_CONCAT\(lb\.name/); assert.match(sql, /cv\.field_id=12\) AS DECIMAL/); assert.match(sql, /cv\.field_id=4\) IN \('1'/);
  throws(() => rb.normalizeDefinition({ record_type: 'ar', columns: ['labels'] }, c), /not a field/);
});
