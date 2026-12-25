// test/sites.trust-blocks.pure.test.js - RX-w7-06, no database. The site elements "Google reviews" and "Project photos": what they draw
// from the data handed to them, escaping, the empty state (nothing for a visitor, a hint in the builder preview), and no name unless asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const B = await import('../src/sites/blocks.js');
const T = await import('../src/sites/site-trust.js');
const { cleanElement, renderSection, ELEMENTS } = B;
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const section = (els) => ({ ...B.cleanSection({ columns: [{ span: 12, elements: els }] }), pad: 'none', width: 'normal' });
const draw = (el, ctx) => renderSection(section([cleanElement(el)]), { base: '/s', ...ctx });

test('both elements exist in the builder description with their own fields and defaults', () => {
  assert.ok(ELEMENTS.google_reviews && ELEMENTS.photo_showcase);
  const r = cleanElement({ type: 'google_reviews' });
  assert.equal(r.count, 3); assert.equal(r.show_names, false); assert.equal(r.heading, '');
  assert.equal(cleanElement({ type: 'photo_showcase' }).count, 6);
  assert.equal(cleanElement({ type: 'photo_showcase', count: 12 }).count, 12);
  assert.throws(() => cleanElement({ type: 'photo_showcase', count: 13 }), /between 1 and 12/, 'the photo count is capped at 12');
  assert.throws(() => cleanElement({ type: 'google_reviews', count: 7 }), /between 1 and 6/, 'the review count is capped at 6');
});

test('reviews: shown from the data, stars by rating, text escaped, no reviewer name unless the owner turns it on', () => {
  const reviews = [{ author: 'Ada L.', rating: 5, body: 'Great <b>work</b> & fast' }, { author: 'Bo C.', rating: 4, body: 'Neat job' }];
  const off = draw({ type: 'google_reviews', count: 3 }, { googleReviews: reviews });
  assert.match(off, /class="greview"/);
  assert.match(off, /Great &lt;b&gt;work&lt;\/b&gt; &amp; fast/);
  assert.doesNotMatch(off, /<b>work/);
  assert.doesNotMatch(off, /Ada L\.|Bo C\./, 'no name by default');
  assert.match(off, /aria-label="5 out of 5"/);
  assert.match(off, /Reviews from Google/);
  const on = draw({ type: 'google_reviews', show_names: true, heading: 'What <neighbors> say' }, { googleReviews: reviews });
  assert.match(on, /Ada L\./);
  assert.match(on, /What &lt;neighbors&gt; say/);
  assert.equal((draw({ type: 'google_reviews', count: 1 }, { googleReviews: reviews }).match(/class="greview"/g) || []).length, 1, 'count limits the list');
});

test('empty state: a visitor sees nothing, the builder preview sees a hint, and nothing is invented', () => {
  for (const type of ['google_reviews', 'photo_showcase']) {
    const live = draw({ type }, {});
    assert.ok(!live.includes(`el-${type}`), `${type} draws nothing for a visitor`);
    assert.ok(!live.includes('rh-note'));
    const prev = draw({ type }, { preview: true });
    assert.match(prev, /class="rh-note"/);
    assert.match(prev, /Visitors see nothing until you do/);
    assert.ok(!draw({ type }, { googleReviews: [], showcasePhotos: [] }).includes(`el-${type}`));
  }
});

test('photos: thumbnails only, escaped address, a fixed alt text, no caption', () => {
  const html = draw({ type: 'photo_showcase', count: 2, heading: 'Our work' }, { showcasePhotos: [
    { src: 'https://ops.example.com/s/abc/thumb/1', alt: 'Completed roofing project photo' },
    { src: 'https://ops.example.com/s/abc/thumb/2?x=1&y="2"', alt: 'Completed roofing project photo' },
    { src: 'https://ops.example.com/s/abc/thumb/3', alt: 'Completed roofing project photo' }] });
  assert.equal((html.match(/<li><img /g) || []).length, 2);
  assert.match(html, /thumb\/2\?x=1&amp;y=&quot;2&quot;/);
  assert.match(html, /alt="Completed roofing project photo"/);
  assert.match(html, /<h3>Our work<\/h3>/);
  assert.doesNotMatch(html, /figcaption|<p>/);
});

test('site-trust: shortName, and the queries are scoped and conservative', () => {
  assert.equal(T.shortName('Ada Lovelace'), 'Ada L.');
  assert.equal(T.shortName('Ada'), 'Ada');
  assert.equal(T.shortName('  '), '');
  assert.equal(T.shortName(null), '');
  const src = read('src/sites/site-trust.js');
  assert.match(src, /FROM crm_reviews WHERE workspace_id=\? AND project_id=\? AND source='google' AND show_in_widget=1 AND spam_status<>'spam' AND rating >= 4 AND body <> ''/);
  assert.match(src, /FROM field_share_links WHERE workspace_id=\? AND project_id=\? AND kind='showcase' AND token IS NOT NULL AND revoked_at IS NULL/);
  assert.match(src, /if \(!ids\.length\) continue;/, 'a showcase link with no picked photos shows nothing');
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /caption|address|job_code|customer/i, 'no caption, address, job code or customer is read');
});

test('the staff builder and the server load both elements', () => {
  const extra = read('src/sites/serve-extra.js');
  assert.match(extra, /hasType\(content, 'google_reviews'\)\) ctx\.googleReviews = await siteReviews\(site\)/);
  assert.match(extra, /hasType\(content, 'photo_showcase'\)\) ctx\.showcasePhotos = await sitePhotos\(site, env\.appOrigin \|\| ''\)/);
});
