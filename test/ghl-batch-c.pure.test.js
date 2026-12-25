// test/ghl-batch-c.pure.test.js - GHL Batch C (19 Communities W8.2 rows). No database, no network: the pure rules
// only - post text (tags, link previews, sanitised CSS, tab labels), the unlock kinds and credential expiry math.
// Run: node scripts/quiet.mjs -- node --test test/ghl-batch-c.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const pt = await import('../src/memberships/post-text.js');
const { unlockDue } = await import('../src/memberships/groups-core.js');
const { credentialExpiry, credentialExpired } = await import('../src/memberships/courses.js');

// ---------- D-A4-130: the first address in a post, and video cards from the address alone ----------
test('firstUrl: finds the first http(s) address and trims trailing punctuation', () => {
  assert.equal(pt.firstUrl('see https://example.com/a,b and https://other.example/x'), 'https://example.com/a,b');
  assert.equal(pt.firstUrl('watch this: https://youtu.be/abc123XYZ.'), 'https://youtu.be/abc123XYZ');
  assert.equal(pt.firstUrl('no links here'), null);
  assert.equal(pt.firstUrl(''), null);
});

test('videoEmbed: YouTube and Vimeo patterns only', () => {
  assert.deepEqual(pt.videoEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { provider: 'youtube', id: 'dQw4w9WgXcQ', thumb: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' });
  assert.equal(pt.videoEmbed('https://youtu.be/dQw4w9WgXcQ').provider, 'youtube');
  assert.equal(pt.videoEmbed('https://www.youtube.com/shorts/dQw4w9WgXcQ').id, 'dQw4w9WgXcQ');
  assert.deepEqual(pt.videoEmbed('https://vimeo.com/123456789'), { provider: 'vimeo', id: '123456789', thumb: null });
  assert.equal(pt.videoEmbed('https://example.com/video.mp4'), null);
});

// ---------- D-A4-129: tag tokens ----------
test('findTagTokens: member names and hash words, in body order', () => {
  const toks = pt.findTagTokens('Hi @Mia Member, see #roof-care and #General');
  assert.deepEqual(toks.map((t) => [t.kind, t.name]), [['member', 'Mia Member'], ['hash', 'roof-care'], ['hash', 'General']]);
  assert.equal(pt.hashName('Roof-Care_Tips'), 'roof care tips');
  assert.deepEqual(pt.findTagTokens('no tags at all'), []);
});

test('splitByTags: resolved tokens become link parts, the rest stays exact text', () => {
  const body = 'Hi @Mia Member, see #roof-care';
  const toks = pt.findTagTokens(body);
  const parts = pt.splitByTags(body, [
    { ...toks[0], kind: 'member', ref_id: 7 },
    { ...toks[1], kind: 'channel', ref_id: 3 },
  ]);
  assert.deepEqual(parts.map((p) => [p.t, p.v]), [['text', 'Hi '], ['link', '@Mia Member'], ['text', ', see '], ['link', '#roof-care']]);
  assert.equal(parts[1].ref_id, 7);
  assert.equal(parts[3].kind, 'channel');
  assert.deepEqual(pt.splitByTags('nothing', []), [{ t: 'text', v: 'nothing' }]);
});

// ---------- D-A4-130: a preview card from fetched HTML ----------
test('previewFromHtml: Open Graph first, plain title after, relative image resolved', () => {
  const html = '<html><head><title>Plain Title</title><meta property="og:title" content="OG Title"><meta property="og:description" content="A description"><meta property="og:image" content="/img/card.png"></head></html>';
  const card = pt.previewFromHtml(html, 'https://example.com/blog/post');
  assert.equal(card.title, 'OG Title');
  assert.equal(card.description, 'A description');
  assert.equal(card.image_url, 'https://example.com/img/card.png');
  const plain = pt.previewFromHtml('<html><head><title>Just This</title></head></html>', 'https://example.com/');
  assert.equal(plain.title, 'Just This');
  assert.deepEqual(pt.previewFromHtml('', 'https://example.com/'), { title: null, description: null, image_url: null }); // no words at all: an empty card, which the fetch path treats as no preview
});

// ---------- D-A4-124: renamed tab labels ----------
test('parseTabLabels: known keys only, cleaned and clipped', () => {
  assert.deepEqual(pt.parseTabLabels(JSON.stringify({ posts: 'Chat', leaderboard: 'Top <members>', bogus: 'x' })), { posts: 'Chat', leaderboard: 'Top members' });
  assert.equal(pt.parseTabLabels('not json'), null);
  assert.equal(pt.parseTabLabels('{}'), null);
  assert.deepEqual(pt.parseTabLabels({ channels: 'Rooms' }), { channels: 'Rooms' });
});

// ---------- D-A4-124: custom CSS from an allow-list, scoped to the group ----------
test('sanitizeCss: allow-listed selectors and properties survive; the rest is dropped', () => {
  const clean = pt.sanitizeCss('h1 { color: red; position: fixed } .panel { background-color: #fff; background-image: url(https://evil.example/x) } div { color: blue } a { color: javascript:alert(1) }');
  assert.match(clean, /h1 \{ color: red \}/);
  assert.match(clean, /\.panel \{ background-color: #fff \}/);
  assert.doesNotMatch(clean, /position|url\(|div|javascript/);
  assert.equal(pt.sanitizeCss('body { color: red }'), '');
});

test('scopeCss: every rule is prefixed with the scope class', () => {
  const scoped = pt.scopeCss(pt.sanitizeCss('h1, .panel { color: red }'), 'grp');
  assert.equal(scoped, '.grp h1, .grp .panel { color: red }');
});

// ---------- GHL-224: when an unlock rule is due ----------
test('unlockDue: level, all, days and buy kinds', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  assert.equal(unlockDue({ kind: 'level', min_level: 2 }, { level: 1 }, now), false);
  assert.equal(unlockDue({ kind: 'level', min_level: 2 }, { level: 2 }, now), true);
  assert.equal(unlockDue({}, { level: 1 }, now), true); // no kind reads as the level kind, level 1
  assert.equal(unlockDue({ kind: 'all' }, { level: 1 }, now), true);
  assert.equal(unlockDue({ kind: 'buy' }, { level: 9 }, now), false); // buying is the only door; never due by time or level
  assert.equal(unlockDue({ kind: 'days', days: 7 }, { level: 1, joinedAt: '2026-11-20T12:00:00Z' }, now), true);
  assert.equal(unlockDue({ kind: 'days', days: 7 }, { level: 1, joinedAt: '2026-11-25T12:00:00Z' }, now), false);
  assert.equal(unlockDue({ kind: 'days', days: 0 }, { level: 1, joinedAt: '2026-11-30T12:00:00Z' }, now), true);
  assert.equal(unlockDue({ kind: 'days', days: 7 }, { level: 1, joinedAt: null }, now), false);
});

// ---------- D-A4-109: credential expiry math ----------
test('credentialExpiry: valid days count from the issue day; no days means no expiry', () => {
  const issued = new Date('2026-01-01T00:00:00Z');
  assert.equal(credentialExpiry(issued, 30).toISOString(), '2026-01-31T00:00:00.000Z');
  assert.equal(credentialExpiry(issued, null), null);
  assert.equal(credentialExpiry(issued, 0), null);
  assert.equal(credentialExpired({ expires_at: '2026-01-31T00:00:00Z' }, new Date('2026-02-01T00:00:00Z')), true);
  assert.equal(credentialExpired({ expires_at: '2026-01-31T00:00:00Z' }, new Date('2026-01-15T00:00:00Z')), false);
  assert.equal(credentialExpired({ expires_at: null }, new Date('2030-01-01T00:00:00Z')), false);
  assert.equal(credentialExpired({}, new Date()), false);
});
