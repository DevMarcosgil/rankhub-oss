// Call tracking + lead-source attribution (CALL_TRACKING): the pure half. Channel resolution from a number and a visit's
// parameters, attribution cleaning, Twilio price parsing and the lead-source rollup math. No database, no carrier.
// The DB half lives in crm.call-tracking.db.test.js and crm.call-tracking.webhook.db.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANNELS, CHANNEL_IDS, channelLabel, resolveChannel, resolveAttribution, priceToCents, aggregateLeadSources } from '../src/crm/phone/call-tracking.js';

test('the channel taxonomy is the six channels of the brief', () => {
  assert.deepEqual(CHANNEL_IDS, ['gbp', 'website', 'lsa', 'google_ads', 'yard_sign', 'custom']);
  assert.equal(CHANNELS.length, 6);
  assert.equal(channelLabel('gbp'), 'Google Business Profile');
  assert.equal(channelLabel('google_ads'), 'Google Ads');
  assert.equal(channelLabel(''), '');
  assert.equal(channelLabel('nope'), '');
});

test('resolveChannel: an explicit channel on the number wins over everything', () => {
  assert.equal(resolveChannel({ channel: 'yard_sign', trackingSource: 'gbp', gclid: 'abc' }), 'yard_sign');
  assert.equal(resolveChannel({ channel: 'lsa', utmMedium: 'cpc' }), 'lsa');
  assert.equal(resolveChannel({ channel: 'bogus', trackingSource: 'gbp' }), 'gbp'); // a value outside the taxonomy is ignored
});

test('resolveChannel: a click id or paid medium means Google Ads', () => {
  assert.equal(resolveChannel({ gclid: 'EAIaIQobChMI' }), 'google_ads');
  assert.equal(resolveChannel({ utmMedium: 'cpc' }), 'google_ads');
  assert.equal(resolveChannel({ utmMedium: 'PPC' }), 'google_ads');
  assert.equal(resolveChannel({ utmSource: 'google', utmMedium: 'cpc', trackingSource: 'website' }), 'google_ads');
});

test('resolveChannel: sources map to their channels, a pool number is the website', () => {
  assert.equal(resolveChannel({ trackingSource: 'gbp' }), 'gbp');
  assert.equal(resolveChannel({ trackingSource: 'lsa' }), 'lsa');
  assert.equal(resolveChannel({ utmSource: 'lsa' }), 'lsa');
  assert.equal(resolveChannel({ inPool: true }), 'website');
  assert.equal(resolveChannel({ trackingSource: 'website' }), 'website');
  assert.equal(resolveChannel({ trackingSource: 'yard-sign' }), 'yard_sign');
  assert.equal(resolveChannel({ trackingSource: 'referral-partner' }), 'custom');
  assert.equal(resolveChannel({}), '');
  assert.equal(resolveChannel({ trackingSource: '' }), '');
});

test('resolveAttribution cleans and caps what a page may pass in', () => {
  const a = resolveAttribution({
    keyword: 'roof repair <script>alert(1)</script> near me',
    source: 'Google', utm_source: ' Google ', utm_medium: 'CPC', utm_campaign: 'Roofing - Richmond',
    utm_term: 'roofers near me', gclid: 'EAIaIQobChMIx_9-2', referrer: 'https://www.google.com/search?q=roof',
    page: '/roof-repair',
  });
  assert.equal(a.utm_source, 'google');
  assert.equal(a.utm_medium, 'cpc');
  assert.equal(a.utm_campaign, 'roofing - richmond');
  assert.equal(a.keyword, 'roofers near me'); // utm_term beats the keyword field
  assert.equal(a.gclid, 'EAIaIQobChMIx_9-2');
  assert.equal(a.referrer, 'www.google.com'); // host only, never the query string
  assert.equal(a.source, 'google');
});

test('resolveAttribution drops junk instead of storing it', () => {
  const a = resolveAttribution({ gclid: 'not a click id!', referrer: 'javascript:alert(1)', utm_source: '***', utm_medium: 'x'.repeat(200) });
  assert.equal(a.gclid, '');
  assert.equal(a.referrer, '');
  assert.equal(a.utm_source, '');
  assert.equal(a.utm_medium.length, 80);
  assert.deepEqual(resolveAttribution({}), { keyword: '', source: '', utm_source: '', utm_medium: '', utm_campaign: '', gclid: '', referrer: '' });
  assert.deepEqual(resolveAttribution(null), { keyword: '', source: '', utm_source: '', utm_medium: '', utm_campaign: '', gclid: '', referrer: '' });
});

test('priceToCents reads a Twilio price only when it is a USD amount', () => {
  assert.equal(priceToCents('-0.0170', 'USD'), 2);
  assert.equal(priceToCents('-1.006', 'USD'), 101); // rounds to the nearest cent
  assert.equal(priceToCents('0', 'USD'), 0);
  assert.equal(priceToCents(null, 'USD'), null);
  assert.equal(priceToCents('', 'USD'), null);
  assert.equal(priceToCents('-0.02', 'EUR'), null); // never guess a currency conversion
  assert.equal(priceToCents('abc', 'USD'), null);
});

test('aggregateLeadSources rolls calls up to jobs and invoice value per channel', () => {
  const sessions = [
    { channel: 'gbp', peer: '+15025550101', contact_id: 11, status: 'completed', price_cents: 3 },
    { channel: 'gbp', peer: '+15025550101', contact_id: 11, status: 'missed', price_cents: null },
    { channel: 'gbp', peer: '+15025550102', contact_id: 12, status: 'completed', price_cents: 2 },
    { channel: 'gbp', peer: '+15025550103', contact_id: null, status: 'missed', price_cents: null }, // unknown caller
    { channel: 'website', peer: '+15025550104', contact_id: 13, status: 'completed', price_cents: 5 },
    { channel: 'website', peer: '+15025550104', contact_id: 13, status: 'completed', price_cents: 5 },
  ];
  const jobsByContact = new Map([[11, [101, 102]], [12, [103]], [13, [104]]]);
  const docsByContact = new Map([
    [11, { invoiced_cents: 500000, paid_cents: 500000 }],
    [12, { invoiced_cents: 120000, paid_cents: 20000 }],
    [13, { invoiced_cents: 75000, paid_cents: 0 }],
  ]);
  const r = aggregateLeadSources({ sessions, jobsByContact, docsByContact });
  const gbp = r.channels.gbp;
  assert.equal(gbp.calls, 4);
  assert.equal(gbp.answered, 2);
  assert.equal(gbp.missed, 2);
  assert.equal(gbp.unique_callers, 3);
  assert.equal(gbp.contacts, 2);
  assert.equal(gbp.unlinked, 1);
  assert.equal(gbp.jobs, 3);
  assert.equal(gbp.invoiced_cents, 620000);
  assert.equal(gbp.paid_cents, 520000);
  assert.equal(gbp.cost_cents, 5);
  assert.equal(gbp.cost_calls, 2);
  assert.equal(gbp.cost_per_won_job_cents, 2); // round(5 / 3)
  const web = r.channels.website;
  assert.equal(web.calls, 2);
  assert.equal(web.unique_callers, 1);
  assert.equal(web.contacts, 1);
  assert.equal(web.jobs, 1);
  assert.equal(web.invoiced_cents, 75000);
  assert.equal(web.cost_per_won_job_cents, 10);
  assert.equal(r.totals.calls, 6);
  assert.equal(r.totals.jobs, 4);
  assert.equal(r.totals.invoiced_cents, 695000);
  assert.equal(r.totals.paid_cents, 520000);
  assert.equal(r.unlinked_calls, 1);
});

test('aggregateLeadSources: cost per won job stays null without priced calls or jobs', () => {
  const r = aggregateLeadSources({ sessions: [{ channel: 'lsa', peer: '+15025550101', contact_id: 1, status: 'completed', price_cents: null }], jobsByContact: new Map(), docsByContact: new Map() });
  assert.equal(r.channels.lsa.cost_cents, 0);
  assert.equal(r.channels.lsa.cost_calls, 0);
  assert.equal(r.channels.lsa.cost_per_won_job_cents, null);
  const empty = aggregateLeadSources({ sessions: [], jobsByContact: new Map(), docsByContact: new Map() });
  assert.deepEqual(empty.channels, {});
  assert.equal(empty.totals.calls, 0);
});
