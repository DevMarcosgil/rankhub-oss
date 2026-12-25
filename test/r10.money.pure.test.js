// r10 money track, pure parts (no database): BUG-004 formula guard on every CSV/XLSX writer, BUG-006 licence guard
// in the writers' claims register, BUG-007 internal spend stripped from report widgets, BUG-008 idempotency key,
// BUG-010 the shared job money calculation. Every name and number is a fake fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCsv, csvCell, formulaSafe } from '../src/util/csv.js';
import { sheetXml } from '../src/util/xlsx.js';
import { reportCsv } from '../src/tools/reports.js';
import { exportRules } from '../src/crm/sites.js';
import { stripInternal } from '../src/simple/prices.js';
import { gridRunKey } from '../src/jobs/map_rank_run.js';
import { jobMoney, repairPriceOverridesBid } from '../src/field/store.js';
import * as voice from '../src/engines/brand-voice.js';
import { loadFacts } from '../src/harvest/qa.js';

const NASTY = ['=1+2 TEST', '+1+1', '-2+3', '@SUM(A1)', '\t=cmd', '\r=cmd', '  =HYPERLINK("http://x")'];

test('BUG-004: toCsv neutralises every formula-looking cell and leaves numbers and plain text alone', () => {
  const out = toCsv([{ key: 'a', label: 'A' }], [...NASTY.map((a) => ({ a })), { a: -12.5 }, { a: '-12.50' }, { a: '+3' }, { a: 'a=b' }, { a: 'Plain note' }, { a: null }]);
  const cells = out.trim().split('\r\n').slice(1);
  assert.equal(cells[0], "'=1+2 TEST");
  assert.equal(cells[1], "'+1+1");
  assert.equal(cells[2], "'-2+3");
  assert.equal(cells[3], "'@SUM(A1)");
  assert.equal(cells[4], "'\t=cmd");
  assert.ok(cells.join('\n').includes(`"'\r=cmd"`) || out.includes(`"'\r=cmd"`), 'a carriage-return cell is quoted and guarded');
  assert.ok(out.includes(`"'  =HYPERLINK(""http://x"")"`), 'leading spaces do not hide a formula');
  assert.ok(out.includes('\r\n-12.5\r\n'), 'a real negative number stays a number');
  assert.ok(out.includes('\r\n-12.50\r\n'), 'a numeric string stays numeric');
  assert.ok(out.includes('\r\n+3\r\n'));
  assert.ok(out.includes('\r\na=b\r\n') && out.includes('\r\nPlain note\r\n'));
  // the header goes through the same guard
  assert.ok(toCsv([{ key: 'x', label: '=evil' }], []).startsWith("'=evil"));
  assert.equal(formulaSafe(5), 5);
  assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
});

test('BUG-004: the xlsx writer, the report CSV and the redirect CSV use the same guard', () => {
  const xml = sheetXml({ columns: [{ key: 'n', label: 'Note' }, { key: 'm', label: 'Amount', kind: 'money' }], rows: [{ n: '=1+2 TEST', m: -500 }] });
  assert.match(xml, /<t xml:space="preserve">'=1\+2 TEST<\/t>/);
  assert.match(xml, /<v>-5<\/v>/, 'money stays a number');
  const csv = reportCsv({ report: { name: '=Report' }, generatedAt: new Date('2026-10-05T00:00:00Z'), widgets: [{ toolkit: 'SEO', title: 'T', vm: { tables: [{ title: 'Rows', columns: [{ key: 'k', label: 'K' }], rows: [{ k: '@x' }] }] } }] });
  assert.match(csv, /^Report,'=Report\r\n/);
  assert.match(csv, /\r\n'@x\r\n/);
  const rules = exportRules([{ source_path: '/a', target_url: '=HYPERLINK("x")', status_code: 301 }], 'csv');
  assert.equal(rules.split('\r\n')[1], `/a,"'=HYPERLINK(""x"")",301`);
});

test('BUG-006: the roofing site never gets the real estate licence; the writer is told it has none; drafts are flagged', () => {
  const facts = loadFacts(); // the shipped data/facts.json
  const lic = facts.licenceRecords.find((l) => l.number === '900100');
  assert.ok(lic, 'the number stays known to the publish gate');
  assert.equal(lic.kind, 'real_estate');
  assert.ok(facts.licences.includes('900100'), 'gate list keeps the number');
  const crr = voice.claimsRegister({ domain: 'acmeroofing.example', name: 'Acme Roofing' }, facts);
  assert.deepEqual(crr.licences, [], 'no licence is offered to the CRR writer');
  assert.equal(crr.roofing, true);
  const prompt = voice.registerPrompt(crr);
  assert.doesNotMatch(prompt, /900100/);
  assert.match(prompt, /No roofing licence is on record/);
  const flags = voice.claimsCheck('Kentucky requires a roofing licence. Ours is 900100. We are licensed roofers.', crr, facts).flags.map((f) => f.kind);
  assert.ok(flags.includes('licence not in register'));
  assert.ok(flags.includes('licence claim: no roofing licence on record'));
  // a licence marked as roofing and scoped to the domain is the only kind a roofing writer may state
  const { licenceRecords, ...raw } = facts; // raw facts.json shape: licences are records or bare strings
  assert.ok(licenceRecords.length);
  const roofingFacts = { ...raw, licences: [...facts.licences.map((n) => ({ number: n, kind: 'real_estate', domains: ['acmeproperty.example'] })), { number: 'RF-1234', kind: 'roofing', label: 'City roofing registration', domains: ['acmeroofing.example'] }] };
  assert.deepEqual(voice.claimsRegister({ domain: 'www.acmeroofing.example' }, roofingFacts).licenceText, ['City roofing registration RF-1234']);
  // an unmarked number (bare string) is never offered to any writer
  assert.deepEqual(voice.claimsRegister({ domain: 'acmeproperty.example' }, { ...raw, licences: ['900100'] }).licences, []);
  // the realty site keeps its licence, labelled as what it is
  assert.deepEqual(voice.claimsRegister({ domain: 'acmeproperty.example' }, facts).licenceText, ['KY real estate licence 900100']);
});

test('BUG-007: report widgets lose internal spend tables, KPIs and the footer cost; client data stays', () => {
  const vm = {
    kpis: [{ label: 'Tracked keywords', value: 9 }, { label: 'Data spend (month)', value: '$0.2360', internal: true }],
    tables: [{ title: 'Data spend by endpoint (this month)', internal: true, rows: [{ endpoint: 'serp/google/maps/live/advanced' }] }, { title: 'API spend by tool', rows: [] }, { title: 'Background jobs', rows: [] }, { title: 'Keywords', rows: [{ k: 'roof repair' }] }],
    source: { name: 'x', cost: 0.236 },
  };
  const out = stripInternal(vm);
  assert.deepEqual(out.kpis.map((k) => k.label), ['Tracked keywords']);
  assert.deepEqual(out.tables.map((t) => t.title), ['Keywords']);
  assert.equal(out.source.cost, null);
  assert.equal(vm.tables.length, 4, 'the input is not mutated');
});

test('BUG-008: the same Run (same request key) maps to one idempotency key; a new Run gets a new one', () => {
  const base = { projectId: 2, keyword: 'Roof Repair', n: 5, radiusKm: 2, lat: 37.7479, lon: -84.2947 };
  assert.equal(gridRunKey({ ...base, rk: 'abc' }), gridRunKey({ ...base, keyword: ' roof repair ', rk: 'abc' }));
  assert.notEqual(gridRunKey({ ...base, rk: 'abc' }), gridRunKey({ ...base, rk: 'abd' }));
  assert.notEqual(gridRunKey({ ...base, rk: 'abc' }), gridRunKey({ ...base, n: 3, rk: 'abc' }));
  assert.notEqual(gridRunKey({ ...base, rk: 'abc' }), gridRunKey({ ...base, gridId: 4, rk: 'abc' }));
  const t = Date.UTC(2026, 9, 5, 12, 1);
  assert.equal(gridRunKey({ ...base, now: t }), gridRunKey({ ...base, now: t + 60000 }), 'no rk: one 10-minute slot');
  assert.match(gridRunKey({ ...base, rk: 'x' }), /^mrrun-[a-f0-9]{40}$/);
});

test('BUG-010: one money calculation (the W03 example: A/P $1,500, A/R payment $4,000, price $10,000)', () => {
  const m = jobMoney({ job_price_cents: 1000000, costs_cents: 0, ap_cents: 150000, received_cents: 400000, billed_cents: 400000, status: 'Sold' });
  assert.equal(m.price_cents, 1000000); assert.equal(m.price_source, 'job');
  assert.equal(m.total_cost_cents, 150000);
  assert.equal(m.gross_profit_cents, 850000, 'GP $8,500 as on Job Profit');
  assert.equal(m.received_cents, 400000);
  assert.equal(m.outstanding_cents, 600000);
  assert.equal(m.margin_pct, 85);
  assert.equal(jobMoney({ job_price_cents: 250000, status: 'Bid Submitted' }).outstanding_cents, null, 'a quote owes nothing');
  assert.equal(jobMoney({ picked_cents: 900000, job_price_cents: 1000000 }).price_source, 'bid');
  assert.equal(jobMoney({ picked_cents: 900000, job_price_cents: 1000000 }).price_cents, 900000, 'a picked bid still wins while it is picked');
  assert.equal(jobMoney({ billed_cents: 300000 }).price_source, 'ar');
  // A typed Repair Price does not change this order. It clears the pick (repairPriceOverridesBid), so the next
  // call has no picked_cents and the Repair Price is the price.
  assert.equal(repairPriceOverridesBid(900000, 1000000), true);
  assert.equal(repairPriceOverridesBid(900000, 900000), false, 'the same amount leaves the pick in place');
  assert.equal(repairPriceOverridesBid(900000, null), false, 'a blank Repair Price does not drop the pick');
  assert.equal(repairPriceOverridesBid(null, 1000000), false);
  const overridden = jobMoney({ picked_cents: null, job_price_cents: 1000000 });
  assert.equal(overridden.price_source, 'job');
  assert.equal(overridden.price_cents, 1000000);
});
