// Spam classifier: one test per rule, plus the "borderline is review, never spam" guarantees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, classifyDomain } from '../src/backlinks/classify.js';

const c = (o) => classify(o).class;

test('vice: casino / pharma / adult in host, title or URL is spam', () => {
  assert.equal(c({ sourceUrl: 'https://best-casino-bonus.net/roofers' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://example.org/p', title: 'Buy Viagra online cheap' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://example.org/p', title: 'Lexington escort service' }), 'spam');
  assert.equal(classify({ sourceUrl: 'https://x.org/porn-links' }).rule, 'vice');
});

test('vice: one passing word in body text is not enough; three is', () => {
  assert.equal(c({ sourceUrl: 'https://news.example.com/a', title: 'Storm damage', text: 'The casino on Main St lost shingles.' }), 'ok');
  assert.equal(c({ sourceUrl: 'https://x.example.com/a', title: 'Home', text: 'casino casino online casino bonus' }), 'spam');
});

test('vice: a normal pharmacy mention is ok', () => {
  assert.equal(c({ sourceUrl: 'https://kroger.com/stores/richmond', title: 'Kroger Richmond pharmacy hours' }), 'ok');
});

test('seo-stats: known scraper hosts are spam', () => {
  for (const h of ['sitelike.org', 'seo-revealed.club', 'bye.fyi', 'www.hypestat.com', 'acmeroofing.example.sitelike.org']) {
    assert.equal(classify({ sourceUrl: `https://${h}/site/acmeroofing.example` }).rule, 'seo-stats', h);
  }
});

test('seo-stats: site-worth and similar-sites pages are spam', () => {
  assert.equal(c({ sourceUrl: 'https://unknown.net/website-worth/acmeroofing.example/' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://unknown.net/x', title: 'acmeroofing.example website worth $1,200' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://unknown.net/sites-like/acmeproperty.example/' }), 'spam');
});

test('free-list: free backlink / directory list pages are spam', () => {
  assert.equal(c({ sourceUrl: 'https://blog.example.com/free-backlinks-2026' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://blog.example.com/p', title: 'Free Directory Submission Sites List 2026' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://blog.example.com/p', title: 'Free dofollow backlinks list' }), 'spam');
});

test('link-seller: priced backlinks / guest posts are spam', () => {
  assert.equal(c({ sourceUrl: 'https://x.com/p', title: 'Buy backlinks - high DA' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://x.com/p', title: 'Advertise', text: 'Guest post on our site for $45, do-follow.' }), 'spam');
  assert.equal(c({ sourceUrl: 'https://x.com/p', title: 'Sponsored post pricing' }), 'spam');
});

test('guest-post without a price is review, never spam', () => {
  const r = classify({ sourceUrl: 'https://kyhomeblog.com/write-for-us', title: 'Write for us' });
  assert.equal(r.class, 'review');
  assert.equal(r.rule, 'guest-post');
});

test('farm-tld: .shop/.xyz with a farm signal is spam', () => {
  assert.equal(c({ sourceUrl: 'https://roof-links.xyz/p', externalLinks: 250 }), 'spam');
  assert.equal(c({ sourceUrl: 'https://abc1234.shop/p', externalLinks: 3 }), 'spam'); // generated host name
});

test('farm-tld: .shop/.xyz without a farm signal is review', () => {
  const r = classify({ sourceUrl: 'https://kentuckyroofing.shop/about', externalLinks: 12 });
  assert.equal(r.class, 'review');
  assert.equal(r.rule, 'farm-tld');
});

test('many-links: 300+ external links is review, not spam', () => {
  assert.equal(c({ sourceUrl: 'https://bigdirectory.com/ky/roofers', externalLinks: 450 }), 'review');
});

test('odd-cctld: .ru host is review, not spam', () => {
  assert.equal(c({ sourceUrl: 'https://mydeepin.ru/x' }), 'review');
});

test('real local links stay ok', () => {
  for (const u of ['https://www.kyrealtors.com/members', 'https://lexington.growthzoneapp.com/directory', 'https://www.bbb.org/us/ky/richmond/profile/roofing', 'https://www.wkyt.com/2026/05/storm', 'https://www.yelp.com/biz/Acme Roofing-richmond']) {
    assert.equal(c({ sourceUrl: u, externalLinks: 40 }), 'ok', u);
  }
});

test('classifyDomain works on a bare domain', () => {
  assert.equal(classifyDomain('sitelike.org').class, 'spam');
  assert.equal(classifyDomain('kyrealtors.com').class, 'ok');
});

test('own network: Marcos properties are ok with rule own-network; scam checkers are SEO-stats spam', () => {
  const r = classify({ sourceUrl: 'https://acmelistings.example/red-river-gorge-in-winter/' });
  assert.equal(r.class, 'ok');
  assert.equal(r.rule, 'own-network');
  assert.equal(classify({ sourceUrl: 'https://www.scamadviser.com/check-website/acmeroofing.example' }).rule, 'seo-stats');
});

test('search engine pages are review, never a mention to pitch', () => {
  const r = classify({ sourceUrl: 'https://www.bing.com/videos/riverview/relatedvideo?q=Acme Property Repair' });
  assert.equal(r.class, 'review');
  assert.equal(r.rule, 'search-page');
});
