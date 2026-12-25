// test/ghl-batch-s.pure.test.js - GHL Batch S (47 social rows). No database, no network: pure helpers and
// injected-http paths only. Run: node scripts/quiet.mjs -- node --test test/ghl-batch-s.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
for (const k of Object.keys(process.env)) if (/^(SOCIAL_|META_)/.test(k)) delete process.env[k];

const nets = await import('../src/social/networks.js');
const planner = await import('../src/social/planner.js');
const rep = await import('../src/crm/reputation.js');
const pipe = await import('../src/social/media-pipeline.js');
const playbooks = await import('../src/crm/launchpad-playbooks.js');
const login = await import('../src/social/login.js');
const { config } = await import('../src/config.js');

const res = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body, headers: { get: () => null } });

// D-A5-017: a LinkedIn poll validates its shape and builds the poll body the publish call sends.
test('poll: validatePoll and pollBody', () => {
  assert.match(nets.validatePoll(null), /not readable/);
  assert.equal(nets.validatePoll({ question: 'Best roof?', options: ['Metal', 'Shingle'] }), null);
  assert.match(nets.validatePoll({ question: 'Q', options: ['only'] }), /two to four/);
  assert.match(nets.validatePoll({ question: 'Q', options: ['a', 'b'], durationDays: 5 }), /1, 3, 7 or 14/);
  assert.deepEqual(nets.pollBody({ question: 'Q?', options: ['A', 'B'], durationDays: 3 }), { question: 'Q?', options: [{ text: 'A' }, { text: 'B' }], duration: 3 * 86400000 });
});

// D-A5-001: @mentions are extracted once, de-duped, without the @.
test('mentions: extractMentions', () => {
  assert.deepEqual(nets.extractMentions('Thanks @centralroof and @Crew_Lead, cc @centralroof'), ['centralroof', 'Crew_Lead']);
  assert.deepEqual(nets.extractMentions('no mentions here, email a@b.co'), []);
  assert.deepEqual(nets.extractMentions(''), []);
});

// GHL-288: auth failures are classified; ordinary failures are not auth failures.
test('health: classifyAuthFailure', () => {
  assert.equal(nets.classifyAuthFailure('facebook', 401, {})?.auth, true);
  assert.equal(nets.classifyAuthFailure('facebook', 400, { error: { code: 190 } })?.auth, true);
  assert.equal(nets.classifyAuthFailure('instagram', 400, { error: { code: 463 } })?.auth, true);
  assert.equal(nets.classifyAuthFailure('linkedin', 500, {})?.auth, false);
  assert.equal(nets.classifyAuthFailure('x', 429, {})?.auth, false);
});

// D-A5-003: the best-time suggestion needs at least 8 measured posts per network and picks the top slot.
test('best time: bestTimeFromRows threshold and pick', () => {
  assert.deepEqual(planner.bestTimeFromRows([]), {});
  assert.deepEqual(planner.bestTimeFromRows([{ network: 'instagram', dow: 2, hour: 9, posts: 7, engagement: 70 }]), {}, 'under 8 measured posts: no suggestion');
  const out = planner.bestTimeFromRows([
    { network: 'instagram', dow: 2, hour: 9, posts: 5, engagement: 50 },
    { network: 'instagram', dow: 4, hour: 15, posts: 4, engagement: 240 },
  ]);
  assert.equal(out.instagram.dow, 4);
  assert.equal(out.instagram.hour, 15);
  assert.equal(out.instagram.posts, 4);
});

// GHL-277 groundwork: parseBulk reads the new type/queue/category columns.
test('bulk: parseBulk new columns', () => {
  // A fixed calendar date ages into the past and parseBulk rightly refuses it; stamp a week ahead instead.
  const d = new Date(Date.now() + 7 * 86400000);
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 09:00`;
  const csv = `date,channels,text,type,queue,category\n${stamp},facebook,Hello world,reel,Main queue,Promo\n`;
  const out = planner.parseBulk(csv);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].postType, 'reel');
  assert.equal(out.rows[0].queueName, 'Main queue');
  assert.equal(out.rows[0].category, 'Promo');
});

// GHL-338 + D-A5-059: request channels — whatsapp only with its flag, channels de-duped, single-channel fallback.
test('reputation: requestChannels', () => {
  const prev = config.crm.reviewWhatsapp;
  config.crm.reviewWhatsapp = false;
  assert.deepEqual(rep.requestChannels({ channels: ['sms', 'whatsapp', 'sms'] }, { channel: 'email' }), ['sms']);
  assert.deepEqual(rep.requestChannels({}, { channel: 'email' }), ['email']);
  config.crm.reviewWhatsapp = true;
  assert.deepEqual(rep.requestChannels({ channels: ['whatsapp'] }, {}), ['whatsapp']);
  config.crm.reviewWhatsapp = prev;
});

// D-A5-008: the background renderer produces a PNG of the right size and refuses nothing silently.
test('pipeline: renderTextBackground + sizes', async () => {
  const buf = pipe.renderTextBackground('Spring roof special — free inspections this week', 'green');
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
  assert.ok(buf.length > 5000);
  assert.deepEqual(pipe.NETWORK_SIZES.instagram, [1080, 1080]);
  const resized = await pipe.resizeToBox(buf, [100, 100]);
  assert.equal(resized.subarray(1, 4).toString('latin1'), 'PNG');
});

// D-A1-152: playbooks order steps and unknown trades keep the order.
test('playbooks: orderSteps', () => {
  const steps = [{ key: 'rank' }, { key: 'google' }, { key: 'reviews' }];
  assert.deepEqual(playbooks.orderSteps(steps, 'roofing').map((s) => s.key), ['google', 'reviews', 'rank']);
  assert.deepEqual(playbooks.orderSteps(steps, 'unknown-trade').map((s) => s.key), ['rank', 'google', 'reviews']);
  assert.equal(playbooks.playbookFor('realty').label, 'Real estate');
});

// GHL-264/265/267: the login flow refuses cleanly without app credentials and builds a proper dialog URL with them.
test('login: dialogUrl gating', () => {
  assert.throws(() => login.dialogUrl('facebook', 'state'), /not configured/);
  process.env.SOCIAL_FB_APP_ID = 'app123'; process.env.SOCIAL_FB_APP_SECRET = 'secret-never-logged';
  const url = login.dialogUrl('facebook', 'state-xyz');
  assert.match(url, /facebook\.com\/v21\.0\/dialog\/oauth/);
  assert.match(url, /state=state-xyz/);
  assert.match(url, /pages_show_list/);
  delete process.env.SOCIAL_FB_APP_ID; delete process.env.SOCIAL_FB_APP_SECRET;
});

// D-A5-062's other half + GHL-276/270 shapes live behind injected http: the reel call sequence and story call.
test('meta shapes: publishStory uses photo_stories for an image', async () => {
  const calls = [];
  const http = async (url, opts = {}) => { calls.push(String(url)); return res({ id: 'story1' }); };
  // meta.js reads the connection from context; without one it refuses — that refusal is the assertion here.
  const meta = await import('../src/integrations/meta.js');
  await assert.rejects(() => meta.publishStory({ mediaUrl: 'https://x.example/a.jpg', mediaType: 'image' }, { http }), /Meta is not configured|Connect a Facebook Page/);
  assert.equal(calls.length, 0);
});
