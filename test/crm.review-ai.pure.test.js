// Pure rules for Reputation's AI replies, summaries, drip mode, listings plan and testimonials (GHL parity wave 2, lane 18).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAgent, replyPrompt, summaryPrompt, cleanOutput, inDripWindow, dripPicks, normalizeListingSettings, recapTable, normalizeCollector, normalizeTestimonial,
} from '../src/crm/review-ai-rules.js';
import { makeEngine, setEngineFactory, ListingsError } from '../src/integrations/listings-engine.js';

const bad = (fn, re, status = 400) => assert.throws(fn, (e) => e.crm === true && e.statusCode === status && (!re || re.test(e.message)));

test('agents: tone from the list, drip hours and limits checked, updates keep what they do not mention', () => {
  const a = normalizeAgent({ name: ' Friendly owner ', tone: 'warm', drip_enabled: '1', drip_per_day: '5' });
  assert.deepEqual(a, { name: 'Friendly owner', tone: 'warm', instructions: '', active: true, drip_enabled: true, drip_min_age_days: 30, drip_per_day: 5, drip_start_hour: 9, drip_end_hour: 17 });
  bad(() => normalizeAgent({ name: 'x', tone: 'sarcastic' }), /Tone/);
  bad(() => normalizeAgent({ name: 'x', drip_per_day: 21 }), /from 1 to 20/);
  bad(() => normalizeAgent({ name: 'x', drip_start_hour: 12, drip_end_hour: 12 }), /after the first/);
  bad(() => normalizeAgent({ name: '' }), /required/);
  const kept = normalizeAgent({ active: '0' }, { name: 'A', tone: 'brief', instructions: 'Short', active: 1, drip_enabled: 1, drip_min_age_days: 60, drip_per_day: 2, drip_start_hour: 8, drip_end_hour: 12 });
  assert.equal(kept.active, false); assert.equal(kept.tone, 'brief'); assert.equal(kept.drip_min_age_days, 60); assert.equal(kept.drip_enabled, true);
});

test('prompts use only the review, address the first name, and treat a low rating plainly', () => {
  const agent = { tone: 'warm', instructions: 'Mention the warranty' };
  const good = replyPrompt({ agent, review: { author: 'Ann Lee', rating: 5, body: 'Great crew' }, business: 'Acme Roofing' });
  assert.match(good.system, /Acme Roofing/); assert.match(good.system, /never invent/); assert.match(good.user, /first name: Ann/); assert.doesNotMatch(good.user, /Lee/);
  assert.doesNotMatch(good.system, /negative/);
  const neg = replyPrompt({ agent, review: { author: 'Bo', rating: 2, body: '' } });
  assert.match(neg.system, /negative/); assert.match(neg.user, /\(no text\)/);
  const sum = summaryPrompt([{ rating: 5, body: 'Fast\nwork' }, { rating: 1, body: null }]);
  assert.match(sum.user, /1\. 5\/5: Fast work/); assert.match(sum.user, /2\. 1\/5: \(no text\)/); assert.match(sum.system, /Do not invent/);
  assert.equal(cleanOutput('```\n"Thanks, Ann!"\n```'), 'Thanks, Ann!');
  bad(() => cleanOutput('   '), /nothing/, 502);
  assert.equal(cleanOutput('x'.repeat(50), 10).length, 10);
});

test('drip: inside the hours, oldest unanswered first, nothing spam, nothing too new, never more than the daily room', () => {
  assert.equal(inDripWindow(9, 9, 17), true); assert.equal(inDripWindow(17, 9, 17), false); assert.equal(inDripWindow(8, 9, 17), false);
  const D = 86400000; const now = 100 * D;
  const rows = [
    { id: 1, reviewed_ms: now - 5 * D }, { id: 2, reviewed_ms: now - 90 * D }, { id: 3, reviewed_ms: now - 40 * D, spam: true },
    { id: 4, reviewed_ms: now - 60 * D, hasReply: true }, { id: 5, reviewed_ms: now - 31 * D }, { id: 6, reviewed_ms: now - 30 * D },
  ];
  assert.deepEqual(dripPicks(rows, { nowMs: now, minAgeDays: 30, remaining: 10 }).map((r) => r.id), [2, 5, 6], 'oldest first; id 1 is too new, 3 is spam, 4 has a reply');
  assert.deepEqual(dripPicks(rows, { nowMs: now, minAgeDays: 30, remaining: 2 }).map((r) => r.id), [2, 5]);
  assert.deepEqual(dripPicks(rows, { nowMs: now, minAgeDays: 30, remaining: 0 }), []);
  assert.deepEqual(dripPicks(rows, { nowMs: now, minAgeDays: 100, remaining: 5 }), []);
});

test('listings plan: Yext or Uberall, an optional resale price in cents, a recap that needs an address', () => {
  assert.deepEqual(normalizeListingSettings({ engine: 'uberall', resale_price: '$49.99' }), { engine: 'uberall', resale_price_cents: 4999, recap_cadence: 'off', recap_email: '' });
  bad(() => normalizeListingSettings({ engine: 'moz' }), /Yext or Uberall/);
  bad(() => normalizeListingSettings({ resale_price: 'cheap' }), /dollar amount/);
  bad(() => normalizeListingSettings({ recap_cadence: 'weekly' }), /who gets/i);
  bad(() => normalizeListingSettings({ recap_cadence: 'daily', recap_email: 'a@b.co' }), /off, weekly or monthly/);
  bad(() => normalizeListingSettings({ recap_cadence: 'weekly', recap_email: 'nope' }), /valid email/);
  assert.equal(normalizeListingSettings({ resale_price: '' }, { engine: 'yext', resale_price_cents: 900, recap_cadence: 'off', recap_email: '' }).resale_price_cents, null, 'a blank price clears it');
  assert.equal(normalizeListingSettings({}, { engine: 'yext', resale_price_cents: 900, recap_cadence: 'off', recap_email: '' }).resale_price_cents, 900);
});

test('recap: click-through is clicks over views and stays blank when there were no views', () => {
  const t = recapTable([{ site: 'Google', views: 200, clicks: 18, completeness: 90 }, { site: 'Bing', views: 0, clicks: 0, completeness: 60 }, { site: 'Yelp', views: 100, clicks: 2 }]);
  assert.deepEqual(t.rows.map((r) => r.ctr), [9, null, 2]);
  assert.deepEqual(t.totals, { views: 300, clicks: 20, ctr: 6.7, completeness: 75 });
  assert.deepEqual(recapTable([]).totals, { views: 0, clicks: 0, ctr: null, completeness: null });
});

test('the listings engine refuses until a key exists, and a fake engine drives the recap', async () => {
  await assert.rejects(() => makeEngine('yext', {}).scorecard(), (e) => e instanceof ListingsError && e.kind === 'needs_key' && /YEXT_API_KEY/.test(e.message));
  await assert.rejects(() => makeEngine('uberall', {}).scorecard(), (e) => e.kind === 'needs_key' && /UBERALL_API_KEY/.test(e.message));
  await assert.rejects(() => makeEngine('yext', { YEXT_API_KEY: 'x' }).scorecard(), (e) => e.kind === 'not_installed', 'a key alone does not invent numbers');
  setEngineFactory(() => ({ scorecard: async () => [{ site: 'Google', views: 10, clicks: 1 }] }));
  assert.equal((await makeEngine('yext').scorecard()).length, 1);
  setEngineFactory(null);
});

test('testimonials: a collector needs a title; an entry needs a name and a https video link or a story', () => {
  // D-A5-063: each collector keeps its own welcome and thank-you text. Omitted means blank.
  assert.deepEqual(normalizeCollector({ title: 'Tell us' }), { title: 'Tell us', prompt: '', active: true, welcome_text: '', thanks_text: '' });
  bad(() => normalizeCollector({ title: '' }), /required/);
  // D-A5-063/064: a media file id and the marketing-consent tick ride on the entry. Neither was sent here.
  assert.deepEqual(normalizeTestimonial({ name: 'Pat', video_url: 'https://loom.example/x' }), { name: 'Pat', email: '', video_url: 'https://loom.example/x', story: '', media_id: null, consent: false });
  assert.equal(normalizeTestimonial({ name: 'Pat', story: 'Great work', email: 'P@Example.com' }).email, 'p@example.com');
  bad(() => normalizeTestimonial({ name: 'Pat' }), /link to your video or write/);
  bad(() => normalizeTestimonial({ name: 'Pat', video_url: 'http://x.example' }), /https/);
  bad(() => normalizeTestimonial({ name: 'Pat', video_url: 'javascript:alert(1)' }), /https/);
  bad(() => normalizeTestimonial({ name: '', story: 'x' }), /required/);
  bad(() => normalizeTestimonial({ name: 'Pat', story: 'x', email: 'bad' }), /valid email/);
});
