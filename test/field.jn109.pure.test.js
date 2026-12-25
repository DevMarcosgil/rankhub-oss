// test/field.jn109.pure.test.js — JobNimbus batch 6 (migration 109) math with no database: insurance figures,
// credit application (never a negative balance or credit), payment reversal, financing payments, time zones.
// Run alone: node --test --test-concurrency=1 test/field.jn109.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ins = await import('../src/field/insurance.js');
const px = await import('../src/crm/payments-extra.js');

test('insurance: RCV less deductible, default depreciation, depreciation outstanding', () => {
  const m = ins.insuranceMath({ rcv_cents: 1500000, acv_cents: 1100000, deductible_cents: 100000, depreciation_received_cents: 150000 });
  assert.equal(m.rcv_less_deductible, 1400000);
  assert.equal(m.acv_less_deductible, 1000000);
  assert.equal(m.depreciation, 400000, 'blank depreciation is RCV - ACV');
  assert.equal(m.recoverable, 400000, 'blank recoverable is all of the depreciation');
  assert.equal(m.depreciation_outstanding, 250000);
  assert.equal(m.claim_total, 1400000, 'a supplement that is not approved does not count');
});

test('insurance: typed depreciation and approved supplement; nothing goes below zero', () => {
  const m = ins.insuranceMath({ rcv_cents: 1000000, acv_cents: 800000, deductible_cents: 50000, depreciation_cents: 200000, recoverable_depreciation_cents: 150000, depreciation_received_cents: 400000, supplement_cents: 120000, supplement_status: 'approved' });
  assert.equal(m.depreciation, 200000);
  assert.equal(m.depreciation_outstanding, 0, 'more released than recoverable is zero outstanding, not negative');
  assert.equal(m.claim_total, 1070000);
  const z = ins.insuranceMath({ rcv_cents: 50000, deductible_cents: 100000 });
  assert.equal(z.rcv_less_deductible, 0);
  assert.equal(z.claim_total, 0);
  assert.deepEqual(ins.insuranceMath(null).rcv_less_deductible, 0, 'an empty claim is all zeros');
  assert.equal(ins.insuranceMath(ins.blankClaim(1)).depreciation_outstanding, 0);
});

test('insurance: job CSV rows carry the claim in dollars and no customer data', () => {
  const claim = { ...ins.blankClaim(7), carrier: 'Fake Mutual', claim_number: 'CLM-1', rcv_cents: 1500000, acv_cents: 1100000, deductible_cents: 100000 };
  const [row] = ins.jobCsvRows([{ id: 7, job_code: '26-07-Fake', status: 'Sold', type: 'Reroof', price_cents: 2000000, customer_name: 'Hidden Person', location_id: 3 }], new Map([[7, claim]]), new Map([[3, 'Richmond']]));
  assert.equal(row.rcv, '15000.00');
  assert.equal(row.rcv_less_deductible, '14000.00');
  assert.equal(row.depreciation_outstanding, '4000.00');
  assert.equal(row.location, 'Richmond');
  assert.ok(!Object.values(row).includes('Hidden Person'));
  assert.deepEqual(Object.keys(row), ins.JOB_CSV_COLUMNS.map(c => c.key));
  const [none] = ins.jobCsvRows([{ id: 8, job_code: '26-08-None', status: 'Needs Bid', price_cents: null }], new Map());
  assert.equal(none.carrier, '');
  assert.equal(none.price, '');
});

const inv = (o = {}) => ({ status: 'issued', total_cents: 100000, paid_cents: 0, credited_cents: 0, ...o });
const cr = (o = {}) => ({ status: 'issued', total_cents: 30000, paid_cents: 0, ...o });
const refuses = (fn, re) => assert.throws(fn, e => e.crm && re.test(e.message));

test('credit: applying reduces the invoice balance and the credit left; statuses follow', () => {
  const m = px.applyCreditMath(inv({ paid_cents: 20000 }), cr(), 30000n);
  assert.equal(m.invoice.credited_cents, 30000n);
  assert.equal(m.invoice.balance_cents, 50000n);
  assert.equal(m.invoice.status, 'partial');
  assert.equal(m.credit.remaining_cents, 0n);
  assert.equal(m.credit.status, 'applied');
  const half = px.applyCreditMath(inv({ total_cents: 10000 }), cr(), 10000n);
  assert.equal(half.invoice.status, 'paid');
  assert.equal(half.credit.status, 'partial');
  assert.equal(half.credit.remaining_cents, 20000n);
});

test('credit: never makes a balance or a credit negative', () => {
  refuses(() => px.applyCreditMath(inv({ total_cents: 10000 }), cr(), 10001n), /more than the invoice balance/);
  refuses(() => px.applyCreditMath(inv(), cr({ paid_cents: 25000 }), 5001n), /left on the credit/);
  refuses(() => px.applyCreditMath(inv({ paid_cents: 60000, credited_cents: 40000 }), cr(), 1n), /more than the invoice balance/);
  refuses(() => px.applyCreditMath(inv(), cr(), 0n), /more than zero/);
  refuses(() => px.applyCreditMath(inv(), cr(), -5n), /more than zero/);
  refuses(() => px.applyCreditMath(inv({ status: 'void' }), cr(), 1n), /invoice is void/);
  refuses(() => px.applyCreditMath(inv(), cr({ status: 'draft' }), 1n), /credit is draft/);
  for (const [i, c, a] of [[inv(), cr(), 30000n], [inv({ total_cents: 1 }), cr(), 1n], [inv({ paid_cents: 99999 }), cr(), 1n]]) {
    const m = px.applyCreditMath(i, c, a);
    assert.ok(m.invoice.balance_cents >= 0n && m.credit.remaining_cents >= 0n);
  }
});

test('reversal: a negative row of the same amount; status falls back', () => {
  const m = px.reversalMath(inv({ paid_cents: 40000, status: 'partial' }), { amount_cents: 40000, reversal_of: null, reversed_at: null });
  assert.equal(m.amount_cents, -40000n);
  assert.equal(m.paid_cents, 0n);
  assert.equal(m.status, 'issued');
  const p = px.reversalMath(inv({ paid_cents: 100000, status: 'paid' }), { amount_cents: 25000, reversal_of: null });
  assert.equal(p.status, 'partial');
  assert.equal(p.paid_cents, 75000n);
  const c = px.reversalMath(inv({ paid_cents: 40000, credited_cents: 60000, status: 'paid' }), { amount_cents: 40000, reversal_of: null });
  assert.equal(c.status, 'partial', 'the credit still covers part of it');
  refuses(() => px.reversalMath(inv({ paid_cents: 10 }), { amount_cents: -10, reversal_of: 4 }), /itself a reversal/);
  refuses(() => px.reversalMath(inv({ paid_cents: 10 }), { amount_cents: 10, reversal_of: null, reversed_at: new Date() }), /already reversed/);
  refuses(() => px.reversalMath(inv({ paid_cents: 5 }), { amount_cents: 10, reversal_of: null }), /less paid/);
});

test('invoice status from paid and credited', () => {
  assert.equal(px.invoiceStatus(100, 0, 0), 'issued');
  assert.equal(px.invoiceStatus(100, 40, 0), 'partial');
  assert.equal(px.invoiceStatus(100, 40, 60), 'paid');
  assert.equal(px.invoiceBalance({ total_cents: 100, paid_cents: 40, credited_cents: 10 }), 50n);
});

test('financing: amortized monthly payment, 0% APR, bad input', () => {
  // $10,000 at 7.99% for 60 months is $202.72/mo (standard amortization table).
  assert.equal(px.monthlyPayment(1000000, 799, 60), 20272);
  // $12,000 at 0% for 12 months is exactly $1,000.
  assert.equal(px.monthlyPayment(1200000, 0, 12), 100000);
  // 0% rounds UP so 12 payments cover $1,000.01.
  assert.equal(px.monthlyPayment(100001, 0, 12), 8334);
  assert.ok(px.monthlyPayment(100001, 0, 12) * 12 >= 100001);
  // $25,000 at 9.99% for 120 months is $330.238... = $330.24/mo (checked with 40-digit decimal math).
  assert.equal(px.monthlyPayment(2500000, 999, 120), 33024);
  assert.equal(px.monthlyPayment(0, 799, 60), 0);
  assert.equal(px.monthlyPayment(1000, 799, 0), 0);
  const lines = px.financingLines(1200000, [{ id: 1, label: 'Same as cash', apr_bp: 0, months: 12, active: 1 }, { id: 2, label: 'Hidden', apr_bp: 0, months: 6, active: 0 }]);
  assert.deepEqual(lines.map(l => [l.label, l.monthly_cents]), [['Same as cash', 100000]]);
  assert.equal(px.aprOf('7.99'), 799);
  assert.equal(px.monthsOf('60'), 60);
  refuses(() => px.aprOf('100'), /under 100%/);
  refuses(() => px.monthsOf('0'), /1 to 360/);
  refuses(() => px.monthsOf('1.5'), /1 to 360/);
});

const settings = await import('../src/field/settings.js');

test('time zones: user override, then workspace default, then America/New_York', () => {
  assert.equal(settings.resolveTz('America/Chicago', 'America/Denver'), 'America/Chicago');
  assert.equal(settings.resolveTz(null, 'America/Denver'), 'America/Denver');
  assert.equal(settings.resolveTz('', ''), 'America/New_York');
  assert.equal(settings.resolveTz('Not/AZone', 'America/Phoenix'), 'America/Phoenix', 'an invalid override falls through');
  assert.equal(settings.resolveTz('Mars/Olympus', 'Also/Bad'), 'America/New_York');
  assert.equal(settings.validTimezone('UTC'), true);
  assert.equal(settings.validTimezone('x'.repeat(65)), false);
  for (const tz of settings.COMMON_TZ) assert.ok(settings.validTimezone(tz), tz);
});

test('feature toggles: defaults, stored overrides, unknown keys ignored', () => {
  const d = settings.featureMap([]);
  assert.equal(d['jobs.insurance_tab'], true);
  assert.equal(d['jobs.financing_calc'], false);
  const m = settings.featureMap([{ k: 'feature.jobs.insurance_tab', v: '0' }, { k: 'feature.jobs.financing_calc', v: '1' }, { k: 'feature.nope', v: '1' }, { k: 'tz.default', v: 'UTC' }]);
  assert.equal(m['jobs.insurance_tab'], false);
  assert.equal(m['jobs.financing_calc'], true);
  assert.ok(!('nope' in m));
  assert.deepEqual(Object.keys(m), settings.FEATURES.map(f => f.key));
});

test('branding: colour is #rrggbb only, logo is a small raster data URL or https link', () => {
  assert.equal(settings.colorOf('#0F6B5C'), '#0f6b5c');
  assert.throws(() => settings.colorOf('red;} body{display:none'), /hex colour/);
  assert.equal(settings.brandCss('#0f6b5c'), ':root{--accent:#0f6b5c;--link:#0f6b5c;}');
  assert.equal(settings.brandCss('#0f6b5c;}x{'), '');
  const png = 'data:image/png;base64,' + Buffer.alloc(1000).toString('base64');
  assert.equal(settings.logoOf(png), png);
  assert.throws(() => settings.logoOf('data:image/svg+xml;base64,PHN2Zz4='), /PNG, JPEG, WebP or GIF/);
  assert.throws(() => settings.logoOf('data:image/png;base64,' + Buffer.alloc(200 * 1024 + 1).toString('base64')), /200 KB/);
  assert.ok(settings.logoOf('data:image/png;base64,' + Buffer.alloc(200 * 1024).toString('base64')));
  assert.equal(settings.logoOf('https://example.com/logo.png'), 'https://example.com/logo.png');
  assert.throws(() => settings.logoOf('http://example.com/logo.png'), /https/);
  assert.throws(() => settings.logoOf('https://example.com/a"onerror="x'), /https/);
  assert.equal(settings.logoBytes(Buffer.alloc(5).toString('base64')), 5);
});

// ---------- PR #97 review fixes (2026-10-05) ----------
test('review 6: tax rate entry takes at most 2 decimals and becomes whole basis points', () => {
  assert.equal(px.rateOf('6'), 600);
  assert.equal(px.rateOf('6.25'), 625);
  assert.equal(px.rateOf('6.1'), 610);
  assert.equal(px.rateOf('7.5%'), 750);
  assert.equal(px.rateOf('0'), 0);
  for (const bad of ['6.125', '-1', 'abc', '', '30.01']) assert.throws(() => px.rateOf(bad), e => e.statusCode === 400, bad);
});

test('review 9: an xlsx cell is cut to 32,767 characters before escaping, never mid-entity or mid-pair', async () => {
  const x = await import('../src/util/xlsx.js');
  const amp = x.cellText('&'.repeat(40000));
  assert.equal(amp, '&amp;'.repeat(x.MAX_CELL));
  const emoji = x.cellText('a'.repeat(x.MAX_CELL - 1) + '\u{1F600}');
  assert.equal(emoji.length, x.MAX_CELL - 1, 'a split surrogate pair is dropped');
  assert.equal(x.cellText('a<b'), 'a&lt;b');
});

test('review 10: the zip writer refuses 4 GB and more instead of writing wrapped sizes', async () => {
  const z = await import('../src/util/zip.js');
  assert.doesNotThrow(() => z.fits32(10, z.ZIP32_LIMIT - 1));
  assert.throws(() => z.fits32(z.ZIP32_LIMIT), e => e.code === 'ZIP_TOO_LARGE' && /4 GB/.test(e.message));
  assert.ok(z.zipBuffer([{ name: 'a.txt', data: 'hi' }]).length > 0);
});

test('review 11: membership cache keys, expiry and clearing', async () => {
  const c = await import('../src/field/membership-cache.js');
  c.clearMemberships();
  const key = c.cacheKey({ id: 7, workspace_id: 3, session_version: 2 });
  assert.equal(key, '7:3:2');
  c.setCached(key, [{ id: 3 }], 1000);
  assert.deepEqual(c.getCached(key, 1500), [{ id: 3 }]);
  assert.equal(c.getCached(key, 1000 + 61000), null, 'expires after a minute');
  c.setCached(key, [], 0); c.setCached('8:3:0', [], 0);
  c.clearMemberships(7);
  assert.equal(c.getCached(key, 1), null);
  assert.deepEqual(c.getCached('8:3:0', 1), []);
  c.clearMemberships();
  assert.equal(c.cacheSize(), 0);
});

test('review 13: report-builder row links open the real pages', async () => {
  const rb = await import('../src/field/report-builder.js');
  assert.equal(rb.RECORD_TYPES.contacts.link({ id: 5 }), '/crm/contacts?contact=5');
  // Report Builder is a Field tool, so document rows open the Field copy of Payments (084e0eb): same page, no app switch,
  // and it works for a workspace that has Field without CRM.
  assert.equal(rb.RECORD_TYPES.invoices.link({ id: 9 }), '/field/payments?tab=invoices&doc=9');
  assert.equal(rb.RECORD_TYPES.estimates.link({ id: 4 }), '/field/payments?tab=estimates&doc=4');
  assert.equal(rb.RECORD_TYPES.payments.link({ document_id: 9 }), '/field/payments?tab=invoices&doc=9');
  const { findTool } = await import('../src/ia.js');
  assert.ok(findTool('field', 'payments'), '/field/payments is a registered tool page');
  assert.match(rb.RECORD_TYPES.invoices.fields.balance_cents.sql, /credited_cents/, 'balance is net of credits');
});
