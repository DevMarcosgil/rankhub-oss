// With SEO_OPPORTUNITIES and SEO_GA4_HEALTH unset, the two new tools are not in the navigation, so no page,
// JSON route, MCP run_tool key or playbook check sees them. Flag off = as main. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.SEO_OPPORTUNITIES;
delete process.env.SEO_GA4_HEALTH;

const { allTools } = await import('../src/ia.js');
const { config } = await import('../src/config.js');

test('flags default off in config', () => {
  assert.equal(config.seo.opportunities, false);
  assert.equal(config.seo.ga4Health, false);
});

test('with the flags off, neither new tool is in the navigation', () => {
  const keys = allTools().map((t) => `${t.toolkit}/${t.slug}`);
  assert.equal(keys.includes('seo/search-opportunities'), false);
  assert.equal(keys.includes('traffic/ga4-health'), false);
});
