import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLKITS } from '../src/ia.js';
import { buildSeoGuide } from '../src/simple/seo-guide.js';

test('the SEO guide gives an optimization sequence and links every SEO navigation tool', () => {
  const project = { id: 2, name: 'Acme Roofing', domain: 'acmeroofing.example' };
  const guide = buildSeoGuide(project);
  const seo = TOOLKITS.find((toolkit) => toolkit.key === 'seo');
  const expected = seo.sections.map((section) => ({ title: section.title, slugs: section.tools.map((tool) => tool.slug) }));

  assert.equal(guide.steps.length, 5);
  assert.match(guide.disclaimer, /can guarantee a #1/i);
  assert.equal(guide.issueFixHref, '/seo/site-audit?project=2');
  assert.deepEqual(guide.toolGroups.map((group) => ({ title: group.title, slugs: group.tools.map((tool) => tool.slug) })), expected);
  assert.ok(guide.steps.every((step) => step.tools.length > 0));
  assert.ok(guide.toolGroups.flatMap((group) => group.tools).every((tool) => tool.href.includes('project=2')));
  assert.ok(guide.toolGroups.flatMap((group) => group.tools).every((tool) => !/[?&]run=1(?:&|$)/.test(tool.href)));

  const traffic = guide.toolGroups.flatMap((group) => group.tools).find((tool) => tool.slug === 'traffic-insights');
  assert.match(traffic.availability, /Google connection/i);
  const blurbs = guide.toolGroups.flatMap((group) => group.tools).map((tool) => tool.blurb).join('\n');
  assert.doesNotMatch(blurbs, /\$\d/, 'the roadmap does not quote a dollar figure');
});
