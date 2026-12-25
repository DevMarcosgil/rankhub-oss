// Lead Tracking pure suite (migration 530): source classification from landing context, town
// classification, window counting, lead normalisation. No database:
//   node --test test/crm.lead-tracking.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifySource, classifyTown, countLeads, normalizeLead, sourceLabel, townLabel, baselineFor } from '../src/leads/tracking.js';

test('classifySource: the receptionist kind always wins', () => {
  assert.equal(classifySource({ kind: 'receptionist', utmSource: 'google' }).source, 'phone_receptionist');
});

test('classifySource: UTM tags', () => {
  assert.equal(classifySource({ utmSource: 'gbp' }).source, 'google_business_profile');
  assert.equal(classifySource({ utmSource: 'google_business_profile' }).source, 'google_business_profile');
  assert.equal(classifySource({ utmSource: 'google', utmMedium: 'organic' }).source, 'google_organic');
  assert.equal(classifySource({ utmSource: 'google' }).source, 'google_organic');
  const paid = classifySource({ utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'spring' });
  assert.equal(paid.source, 'other'); // paid Google is never upgraded to organic
  assert.equal(paid.sourceDetail, 'spring'); // the campaign is the evidence kept
  assert.equal(classifySource({ utmSource: 'directory:yelp.com' }).source, 'directory:yelp.com');
  assert.equal(classifySource({ utmSource: 'yelp.com' }).source, 'directory:yelp.com');
  assert.equal(classifySource({ utmSource: 'newsletter' }).source, 'other');
});

test('classifySource: referring site when there is no UTM', () => {
  assert.equal(classifySource({ referrer: 'https://www.google.com/search?q=roof+repair' }).source, 'google_organic');
  assert.equal(classifySource({ referrer: 'https://www.google.com/maps/place/Acme Roofing' }).source, 'google_business_profile');
  assert.equal(classifySource({ referrer: 'https://www.yelp.com/biz/Acme Roofing' }).source, 'directory:yelp.com');
  assert.equal(classifySource({ referrer: 'https://m.thumbtack.com/ky/richmond' }).source, 'directory:thumbtack.com');
  const ref = classifySource({ referrer: 'https://richmondregister.com/news/story' });
  assert.equal(ref.source, 'referral');
  assert.equal(ref.sourceDetail, 'richmondregister.com');
  assert.equal(classifySource({ referrer: '' }).source, 'direct');
  assert.equal(classifySource({}).source, 'direct');
});

test('classifyTown: service-area towns from free text', () => {
  assert.equal(classifyTown('123 Main St, Richmond, KY 40475'), 'Richmond');
  assert.equal(classifyTown('45 W Vine St, Lexington, KY'), 'Lexington');
  assert.equal(classifyTown('Winchester, KY'), 'Winchester');
  assert.equal(classifyTown('Berea KY'), 'Berea');
  assert.equal(classifyTown('Irvine, Kentucky'), 'Irvine');
  assert.equal(classifyTown('Beattyville'), 'Beattyville');
  assert.equal(classifyTown('a cabin near the Red River Gorge'), 'Gorge');
  assert.equal(classifyTown('Slade, KY'), 'Gorge');
  assert.equal(classifyTown('Stanton (Powell County)'), 'Gorge');
  assert.equal(classifyTown('Louisville, KY'), 'other');
  assert.equal(classifyTown(''), 'other');
  assert.equal(classifyTown(null), 'other');
  assert.equal(classifyTown('RICHMOND'), 'Richmond'); // case-insensitive
});

test('countLeads: windows, buckets and the booked count', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const rows = [
    { source: 'google_organic', town: 'Richmond', status: 'new', created_at: '2026-11-29T12:00:00Z' },
    { source: 'google_organic', town: 'Richmond', status: 'booked', created_at: '2026-11-25T12:00:00Z' },
    { source: 'directory:yelp.com', town: 'Lexington', status: 'contacted', created_at: '2026-11-10T12:00:00Z' },
    { source: 'phone_receptionist', town: 'other', status: 'new', created_at: '2026-08-01T12:00:00Z' },
  ];
  const d7 = countLeads(rows, 7, now);
  assert.equal(d7.total, 2);
  assert.equal(d7.booked, 1);
  assert.deepEqual(d7.bySource, [{ key: 'google_organic', count: 2 }]);
  assert.deepEqual(d7.byTown, [{ key: 'Richmond', count: 2 }]);
  const d30 = countLeads(rows, 30, now);
  assert.equal(d30.total, 3);
  assert.equal(d30.bySource.length, 2);
  const d90 = countLeads(rows, 90, now);
  assert.equal(d90.total, 3); // the August row is outside even 90 days
  assert.equal(countLeads(rows, 45, now).days, 30); // unknown window falls back to 30
});

test('normalizeLead: kinds, directory shape, ids and the town fallback', () => {
  const v = normalizeLead({ source: 'directory:yelp.com', channel: 'form', townText: 'Berea, KY', contactId: 7, refType: 'appointment', refId: 9 });
  assert.equal(v.source, 'directory:yelp.com');
  assert.equal(v.town, 'Berea');
  assert.equal(v.contactId, 7);
  assert.equal(v.refId, 9);
  assert.equal(normalizeLead({ source: 'made-up-source' }).source, 'other'); // never stored raw
  assert.equal(normalizeLead({}).source, 'direct');
  assert.equal(normalizeLead({ town: 'Lexington' }).town, 'Lexington');
  assert.throws(() => normalizeLead({ channel: 'smoke-signal' }), /Unknown lead channel/);
});

test('labels and the CRR baseline', () => {
  assert.equal(sourceLabel('directory:yelp.com'), 'Directory: yelp.com');
  assert.equal(sourceLabel('google_organic'), 'Google (organic search)');
  assert.equal(townLabel('Gorge'), 'Red River Gorge area');
  assert.equal(baselineFor('acmeroofing.example')?.googleClicks28d, 21);
  assert.equal(baselineFor('www.acmeroofing.example')?.modeledLeadsPerMonth, '1–2');
  assert.equal(baselineFor('acmeproperty.example'), null);
});
