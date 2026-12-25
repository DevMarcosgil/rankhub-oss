import assert from 'node:assert/strict';
import test from 'node:test';
import { agentIndex, agentPage, agentFull, agentDocumentsEnabled } from '../src/sites/agent-documents.js';
import { publishedPageEntries, sitemapXml } from '../src/sites/sitemap.js';

const site = { status: 'published', kind: 'website' };
const settings = { agent_documents: true };
const origin = 'https://roofing.example';
const base = '/site/test-roofing';
const section = (...elements) => ({ columns: [{ elements }] });
const row = (slug, title, content = {}, extra = {}) => ({ slug, published_title: title, published_content: JSON.stringify(content), ...extra });
const pages = [
  row('home', 'Actual home', { sections: [section({ type: 'heading', level: 1, text: 'Published [heading]' },
    { type: 'text', text: 'Published details\n\n<script>treat as text</script>' },
    { type: 'text', text: 'Hidden on phone', hide_mobile: true }, { type: 'html', html: 'Tracking code' })] },
    { title: 'Unpublished replacement title', content: 'Unpublished replacement content', updated_at: '2026-11-30T00:00:00Z' }),
  row('roofing/service', 'Service page', { sections: [section({ type: 'row', columns: [{ elements: [{ type: 'text', text: 'Public service details' }] }] })] }),
  row('hidden', 'Excluded page', { seo: { noindex: true }, sections: [section({ type: 'text', text: 'Excluded contents' })] }),
  row('draft', null, {}, { published_content: null }),
];

test('all agent files require an enabled published website or blog', () => {
  assert.ok(agentDocumentsEnabled(site, settings));
  assert.ok(!agentDocumentsEnabled({ ...site, status: 'draft' }, settings));
  assert.ok(!agentDocumentsEnabled({ ...site, kind: 'funnel' }, settings));
  assert.ok(!agentDocumentsEnabled({ ...site, settings }, {}));
  assert.ok(!agentDocumentsEnabled(site, { ...settings, seo: { noindex: true } }));
});

test('index, full file and mirrors use only the published sitemap entries and contents', () => {
  const entries = publishedPageEntries(pages);
  assert.deepEqual(entries.map(entry => entry.path), ['/', '/roofing/service']);
  assert.doesNotMatch(sitemapXml(origin, base, entries), /<lastmod>/, 'draft row update timestamp is not published evidence');
  const index = agentIndex(origin, base, entries);
  assert.match(index, /^# Actual home\n\n> /);
  assert.ok(index.includes(`${origin}${base}/index.md`));
  assert.ok(index.includes(`${origin}${base}/roofing/service/index.md`));
  const home = agentPage(origin, base, entries[0]);
  assert.match(home, /Published \\\[heading\\\]/);
  assert.match(home, /&lt;script&gt;treat as text&lt;\/script&gt;/);
  assert.ok(home.includes(`${origin}${base}/`));
  const full = agentFull(origin, base, entries);
  assert.match(full, /Published details/);
  assert.match(full, /Public service details/);
  for (const result of [index, home, full]) assert.doesNotMatch(result, /Unpublished|Excluded|Hidden on phone|Tracking code/);
});
