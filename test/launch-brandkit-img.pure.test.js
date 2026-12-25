// Launch Studio brand-kit mark sizing — regression for the oversized monogram on
// /grow/launch (Classic): brandKit() emitted an inline SVG with a viewBox but no
// width/height, so it had no intrinsic size and the Classic shell (which carries
// no sizing CSS for it, unlike ROS .studio-brand svg{width:72px} and the exported
// site's header svg{width:50px}) laid it out at full container width. The mark
// must carry its own bounded size (64x64, the approved swatch treatment) so it
// renders at brand-swatch size in any shell; CSS-sized contexts still override.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3306/rankhub_test_brandkit_img';
process.env.NODE_ENV = 'test';

const { brandKit } = await import('../src/seo/launch-export.js');

const brief = { name: 'Acme Roofing', primary: '#036859' };

test('brandKit: the generated monogram SVG carries an intrinsic 64x64 size', () => {
  const { logo } = brandKit(brief);
  const tag = logo.match(/<svg[^>]*>/);
  assert.ok(tag, 'logo is an svg');
  assert.match(tag[0], /width="64"/, 'svg width attribute bounds the mark');
  assert.match(tag[0], /height="64"/, 'svg height attribute bounds the mark');
  assert.match(tag[0], /viewBox="0 0 100 100"/, 'viewBox preserved so CSS-sized contexts still scale it');
});

test('view: Classic Launch Studio renders the brand-kit mark at swatch size', async () => {
  const view = {
    project: { id: 2, name: 'Acme Roofing', domain: 'acmeroofing.example' },
    brief: { ...brief, idea: 'Repair-first roofing contractor', area: 'Richmond, KY', services: ['Roof Leak Repair'], competitors: [], email: '', phone: '' },
    revision: 2, approved: false, siteId: null, history: [],
    watched: [],
    site: { title: 'Roof Leak Repair in Lexington, KY | Acme Roofing', description: 'Repair-first roof leak repair.' },
    suggestions: { title: 't', description: 'd', headline: 'h' },
    queries: [], market: { researched: 0, total: 0, withVolume: 0 },
    checks: [], capture: { linked: false, forms: [] },
    preview: '/ros/grow/launch/preview?project=2',
    handoff: { reads: [], proposal: null },
  };
  const vm = { state: 'ok', extra: { view, kit: brandKit(view.brief), host: '', mcpUrl: 'https://app.example/mcp', crm: false, error: '', saved: false, today: '2026-12-25', zipUrl: '' } };
  const viewBase = { project: { id: 2 }, query: {}, asset: (s) => s, tool: { title: 'Launch Studio', slug: 'launch', inputs: [] }, toolPath: () => '/grow/launch', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
  const html = await ejs.renderFile(path.resolve('views/tools/grow-launch.ejs'), { ...viewBase, vm }, { views: [path.resolve('views')] });
  const section = html.slice(html.indexOf('Brand kit'));
  const tag = section.match(/<svg[^>]*>/);
  assert.ok(tag, 'brand kit section renders the mark');
  assert.match(tag[0], /width="64"/, 'rendered mark is width-bounded at 64');
  assert.match(tag[0], /height="64"/, 'rendered mark is height-bounded at 64');
});
