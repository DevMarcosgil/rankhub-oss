// Offline, synthetic aggregate fixtures. No record details or live names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPermitEvidence, PERMIT_CAVEAT, PERMIT_CITIES } from '../src/seo/permit-evidence.js';

const input = { city: 'chicago', company: "Sample O'Brien Roofing, LLC", month: '2025-12' };
const make = (area = '1', n = '4', type = 'RENOVATION/ALTERATION') => ({
  permit_type: 'PERMIT - ' + type, community_area: area, n,
});
const mock = (t, fn) => t.mock.method(globalThis,'fetch',fn);

test('request only monthly counts by type and community area, paired to a single contractor role per slot', async t => {
  const fetch = mock(t, async () => Response.json([make()]));
  const result = await fetchPermitEvidence(input);
  assert.equal(fetch.mock.callCount(),1);
  const [raw, init] = fetch.mock.calls[0].arguments;
  const url = new URL(raw);
  assert.equal(url.origin+url.pathname, 'https://data.cityofchicago.org/resource/ydr8-5enu.json');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  const args = Object.fromEntries(url.searchParams);
  assert.equal(args.$select, 'permit_type,community_area,count(*) AS n');
  assert.equal(args.$group, 'permit_type,community_area');
  assert.doesNotMatch(url.search, /address|phone|email|street|latitud|longitud|work_description|reported_cost/i);
  assert.match(args.$where, /issue_date >= '2025-12-01T00:00:00' AND issue_date < '2026-01-01T00:00:00'/);
  for (let i=1;i<=15;i++) {
    const clause = args.$where.split('upper(contact_' + i + '_name) = ')[1];
    assert.ok(clause.startsWith("'SAMPLE O''BRIEN ROOFING, LLC'"), 'escape the apostrophe');
    assert.ok(args.$where.includes('contact_' + i + "_type like 'CONTRACTOR-%'"));
  }
  assert.match(args.$where, /not like '%OWNER%'/i);
  assert.deepEqual(result, [{
    kind:'permits', label:'2025-12 · Renovation or alteration', value:'4 permits',
    source:'City of Chicago · Building Permits', url:'https://data.cityofchicago.org/Buildings/Building-Permits/ydr8-5enu',
    observedOn: new Date().toISOString().slice(0,10), zone:'Rogers Park', count:4, lat:42.01, lon:-87.67,
  }]);
  assert.match(PERMIT_CAVEAT, /complete/i);
  assert.match(PERMIT_CAVEAT, /name/i);
  assert.match(PERMIT_CAVEAT, /paid|payment/i);
  assert.ok(Object.hasOwn(PERMIT_CITIES,'chicago'));
});

test('no remote lookup for unsupported city, bad dates, wildcards, personal names or arbitrary predicates', async t => {
  const fetch = mock(t, () => { throw new Error('network should not run'); });
  for (const data of [
    { city:'https://example.com' }, { city:'constructor' }, { month:'2005-12' }, { month:'2024-2' },
    { month:'2025-13' }, { month:'2999-01' }, { month:'2025-01\n' }, { company:'Jane Sample' },
    { company:' Sample% LLC' }, { company:"Sample' OR 1=1 -- LLC" }, { company:'X\nLLC' },
    { company:'a'.repeat(201)+' Inc' }, { company:['Sample LLC'] }, { company:'person@example.com LLC' },
  ]) await assert.rejects(fetchPermitEvidence({ ...input, ...data }), { statusCode:400 });
  assert.equal(fetch.mock.callCount(),0);
});

test('all 77 public zone centroids are coarse, stable across companies and independent of permit rows', async t => {
  const rows = Array.from({length:77},(_,i) => make(String(i+1),'1','NEW CONSTRUCTION'));
  mock(t,async () => Response.json(rows));
  const results = await fetchPermitEvidence(input);
  assert.equal(new Set(results.map(r => r.zone)).size,77);
  for (const r of results) {
    assert.ok(r.lat>=41.6 && r.lat<42.1 && r.lon>=-88.1 && r.lon<=-87.45);
    assert.equal(Number(r.lat.toFixed(2)),r.lat);
    assert.equal(Number(r.lon.toFixed(2)),r.lon);
    assert.equal(r.value,'1 permit');
  }
  assert.deepEqual(results,await fetchPermitEvidence({ ...input, company:'Second Sample, Inc.' }));
});

test('a zero zone and absent community area combine without fake coordinates, and categories remain distinct', async t => {
  mock(t,async () => Response.json([
    { permit_type:'PERMIT - SIGNS',n:'2' }, make('0','3','SIGNS'),
    { permit_type:'PERMIT – EXPRESS PERMIT PROGRAM', community_area:'32', n:'4' },
    make('32','1','SIGNS'),
  ]));
  const rows = await fetchPermitEvidence(input);
  assert.equal(rows.length,3);
  const unknown = rows.find(r => r.count===5);
  assert.equal(unknown.zone,'Community area unavailable');
  assert.ok(!('lat' in unknown) && !('lon' in unknown));
  assert.equal(rows.filter(r => r.zone==='Loop').length,2);
  assert.equal(rows.find(r => r.count===4).label,'2025-12 · Express permit program');
});

test('no match stays empty',async t => {
  mock(t, async () => Response.json([]));
  assert.deepEqual(await fetchPermitEvidence(input),[]);
});

test('discard malformed, oversized, partial, extra or unexpectedly detailed payloads',async t => {
  let response;
  mock(t,async () => response);
  for (const data of [
    [make('78')], [make('1','-1')], [make('2','1.5')], [make('1','9999999999999999999999999')],
    [make('3','1','<script>untrusted</script>')], [make(),make()], [{ ...make(), street_name:'private' }],
    Array.from({length:1001},() => make()), { data:[] }, [null],
  ]) {
    response=Response.json(data);
    await assert.rejects(fetchPermitEvidence(input),{statusCode:502});
  }
  for (response of [new Response('['),new Response(' '.repeat(200000)+'[]'),Response.json([],{status:206})]) {
    await assert.rejects(fetchPermitEvidence(input),{statusCode:502});
  }
});

test('provider failures do not disclose company names, request URLs or private responses',async t => {
  let status;
  mock(t, async url => {
    if (!status) throw new Error(String(url));
    return new Response('private response', {status});
  });
  for (status of [429,503,403,302,null]) {
    await assert.rejects(fetchPermitEvidence(input),e => {
      assert.ok([502,503].includes(e.statusCode));
      assert.doesNotMatch(e.message,/SAMPLE|private response|https|contact_1_name/i);
      return true;
    });
  }
});

test('a request keeps its original month across asynchronous work and errors have the tool contract', async t => {
  const values = { ...input, month:'2024-02' };
  const transport = mock(t,async () => {
    values.month = '<script>bad()</script>';
    return Response.json([make()]);
  });
  const [row] = await fetchPermitEvidence(values);
  const where = new URL(transport.mock.calls[0].arguments[0]).searchParams.get('$where');
  assert.match(where, /issue_date < '2024-03-01T00:00:00'/);
  assert.equal(row.label,'2024-02 · Renovation or alteration');
  await assert.rejects(fetchPermitEvidence(values),{statusCode:400,crm:true});
  assert.equal(transport.mock.callCount(),1);
});
