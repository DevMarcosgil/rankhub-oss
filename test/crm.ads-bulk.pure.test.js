// Pure rules and adapters for ad reports and bulk SMS batches (GHL parity wave 2, lane 18). Fake http only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAdSettings, trackedUrl, metaRows, googleRows, aggregate, paginate, pickColumns, rangeOf, normalizeRun, dueTimes } from '../src/crm/ads-rules.js';
import { makeAds, adsConfigured, AdsError, META_VERSION } from '../src/integrations/ads-insights.js';

const bad = (fn, re) => assert.throws(fn, (e) => e.crm === true && e.statusCode === 400 && (!re || re.test(e.message)));
const json = (status, body) => ({ ok: status < 300, status, json: async () => body });

test('ad settings: ids are digits, the tracking template must carry utm_campaign and no spaces', () => {
  assert.deepEqual(normalizeAdSettings({ google_customer_id: '123-456-7890', meta_account_id: 'act_98765', utm_template: 'utm_source=google&utm_medium=cpc&utm_campaign={campaignname}' }),
    { google_customer_id: '1234567890', meta_account_id: '98765', utm_template: 'utm_source=google&utm_medium=cpc&utm_campaign={campaignname}' });
  bad(() => normalizeAdSettings({ google_customer_id: '12345' }), /10 digits/);
  bad(() => normalizeAdSettings({ meta_account_id: 'abc' }), /digits only/);
  bad(() => normalizeAdSettings({ utm_template: 'utm_source=google' }), /utm_campaign/);
  bad(() => normalizeAdSettings({ utm_template: 'utm_campaign=a b' }), /no spaces/);
  bad(() => normalizeAdSettings({ utm_template: 'utm_campaign=<script>' }), /no spaces/);
  assert.equal(normalizeAdSettings({}, { google_customer_id: '1234567890', meta_account_id: '', utm_template: '' }).google_customer_id, '1234567890', 'an update keeps what it does not mention');
  assert.equal(trackedUrl('https://example.com/roof?x=1#top', 'utm_campaign={campaign}'), 'https://example.com/roof?x=1&utm_campaign={campaign}#top');
  assert.equal(trackedUrl('https://example.com/', 'utm_campaign=a'), 'https://example.com/?utm_campaign=a');
  bad(() => trackedUrl('http://example.com', 'utm_campaign=a'), /https/); bad(() => trackedUrl('not a url', 'x'), /https/); bad(() => trackedUrl('https://example.com', ''), /template/);
});

test('provider replies become daily rows in cents; junk rows are dropped, nothing is invented', () => {
  const meta = metaRows({ data: [
    { campaign_id: '11', campaign_name: 'Roof repair', date_start: '2026-10-01', spend: '12.34', impressions: '1000', clicks: '40', actions: [{ action_type: 'lead', value: '3' }, { action_type: 'link_click', value: '40' }, { action_type: 'offsite_conversion.fb_pixel_lead', value: '1' }] },
    { campaign_name: 'No id', date_start: '2026-10-01' }, { campaign_id: '12', date_start: 'bad' },
  ] });
  assert.deepEqual(meta, [{ campaign_id: '11', campaign: 'Roof repair', day: '2026-10-01', spend_cents: 1234, impressions: 1000, clicks: 40, conversions: 4 }]);
  const google = googleRows([{ results: [{ campaign: { id: '7', name: 'Search' }, segments: { date: '2026-10-02' }, metrics: { costMicros: '45670000', impressions: '500', clicks: '20', conversions: 2.5 } }, { campaign: { name: 'x' }, segments: { date: '2026-10-02' } }] }]);
  assert.deepEqual(google, [{ campaign_id: '7', campaign: 'Search', day: '2026-10-02', spend_cents: 4567, impressions: 500, clicks: 20, conversions: 2.5 }]);
  assert.deepEqual(metaRows(null), []); assert.deepEqual(googleRows({}), []);
});

test('aggregate: ratios over zero stay blank, leads match a campaign by name, columns and pages are clamped', () => {
  const rows = [
    { campaign_id: '1', campaign: 'Roof Repair', spend_cents: 10000, impressions: 1000, clicks: 50, conversions: 2 },
    { campaign_id: '1', campaign: 'Roof Repair', spend_cents: 5000, impressions: 500, clicks: 25, conversions: 1 },
    { campaign_id: '2', campaign: 'Brand', spend_cents: 0, impressions: 0, clicks: 0, conversions: 0 },
  ];
  const a = aggregate(rows, new Map([['roof repair', 5]]));
  assert.deepEqual(a.rows.map((r) => [r.campaign, r.spend_cents, r.ctr, r.cpc_cents, r.leads, r.cpl_cents]), [['Roof Repair', 15000, 5, 200, 5, 3000], ['Brand', 0, null, null, 0, null]]);
  assert.deepEqual(a.totals, { spend_cents: 15000, impressions: 1500, clicks: 75, conversions: 3, leads: 5, ctr: 5, cpc_cents: 200, cpl_cents: 3000 });
  assert.equal(aggregate([]).totals.ctr, null);
  assert.deepEqual(pickColumns('clicks,spend,nope,clicks'), ['campaign', 'clicks', 'spend']); assert.equal(pickColumns('').includes('cpl'), true); assert.equal(pickColumns(['nope'])[0], 'campaign');
  assert.deepEqual(paginate(Array.from({ length: 60 }, (_, i) => i), 3, 25), { page: 3, pages: 3, total: 60, rows: Array.from({ length: 10 }, (_, i) => 50 + i) });
  assert.equal(paginate([], 9).page, 1); assert.equal(paginate([1, 2, 3], 99, 2).page, 2); assert.equal(rangeOf('1y'), '30d'); assert.equal(rangeOf('7d'), '7d');
});

test('ad clients refuse without keys and parse a fake reply (Meta pages, Google token + stream)', async () => {
  assert.equal(adsConfigured('meta', {}), false);
  await assert.rejects(() => makeAds('meta', { env: {} }).days({ account: '1', from: '2026-10-01', to: '2026-10-02' }), (e) => e instanceof AdsError && e.kind === 'needs_key' && /META_ADS_TOKEN/.test(e.message));
  await assert.rejects(() => makeAds('google', { env: {} }).days({ account: '1', from: '2026-10-01', to: '2026-10-02' }), (e) => e.kind === 'needs_key' && /GOOGLE_ADS_DEVELOPER_TOKEN/.test(e.message));
  const seen = [];
  const http = async (url) => {
    seen.push(url);
    if (!url.includes('page=2')) return json(200, { data: [{ campaign_id: '1', campaign_name: 'A', date_start: '2026-10-01', spend: '1.00', impressions: '10', clicks: '1' }], paging: { next: 'https://graph.facebook.com/next?page=2' } });
    return json(200, { data: [{ campaign_id: '2', campaign_name: 'B', date_start: '2026-10-01', spend: '2.50', impressions: '20', clicks: '2' }] });
  };
  const rows = await makeAds('meta', { env: { META_ADS_TOKEN: 'tok' }, http }).days({ account: '555', from: '2026-10-01', to: '2026-10-02' });
  assert.deepEqual(rows.map((r) => [r.campaign_id, r.spend_cents]), [['1', 100], ['2', 250]]);
  assert.ok(seen[0].includes(`/${META_VERSION}/act_555/insights`) && seen[0].includes('level=campaign') && seen[0].includes('access_token=tok'));
  const denied = makeAds('meta', { env: { META_ADS_TOKEN: 'bad' }, http: async () => json(401, { error: { message: 'Invalid OAuth' } }) });
  await assert.rejects(() => denied.days({ account: '1', from: '2026-10-01', to: '2026-10-02' }), (e) => e.kind === 'revoked' && /Invalid OAuth/.test(e.message));
});

test('bulk SMS: a batch has a name, a text under 1000 characters and sane sizes; recipients are released batch by batch', () => {
  assert.deepEqual(normalizeRun({ name: ' Storm  follow-up ', body: 'Hi {{contact.first_name}}' }), { name: 'Storm follow-up', body: 'Hi {{contact.first_name}}', batch_size: 50, interval_minutes: 15 });
  bad(() => normalizeRun({ name: '', body: 'x' }), /Name the batch/); bad(() => normalizeRun({ name: 'x', body: '  ' }), /Write the text/); bad(() => normalizeRun({ name: 'x', body: 'y'.repeat(1001) }), /1000/);
  bad(() => normalizeRun({ name: 'x', body: 'y', batch_size: 0 }), /from 1 to 200/); bad(() => normalizeRun({ name: 'x', body: 'y', interval_minutes: 4 }), /from 5 to 1440/);
  const t = dueTimes(5, 1000, 2, 10);
  assert.deepEqual(t, [1000, 1000, 1000 + 600000, 1000 + 600000, 1000 + 1200000]);
  assert.deepEqual(dueTimes(0, 1, 1, 5), []);
});
