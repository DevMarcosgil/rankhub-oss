import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { identity } from '../src/i18n.js';
import { layoutWorkflowMap } from '../src/crm/workflow-map-layout.js';

const filename = fileURLToPath(new URL('../views/tools/crm-workflow-map.ejs', import.meta.url));
const render = (map, focus) => ejs.render(readFileSync(filename, 'utf8'), {
  vm: { state: 'ok', extra: { map, graph: layoutWorkflowMap(map, focus), search: '', status: 'draft', linked: false } },
  project: { id: 7 }, tr: identity,
}, { filename, includer: () => ({ template: '<!-- existing app chrome -->' }) });

test('the workflow map route view renders escaped real connections and preserves filter and table alternatives', () => {
  const map = {
    nodes: [{ id: 1, name: 'Intake <script>bad()</script>', folder: 'Operations', status: 'draft', enrolled: 0 }],
    linked: [{ id: 8, name: 'Follow-up' }],
    edges: [{ from: 1, to: 8, kind: 'add', step: 1 }, { from: 1, to: 36651, kind: 'remove', to_missing: true, disabled: true, step: 2 }],
  };
  const html = render(map, '1');
  assert.match(html, /<form method="get" action="\/crm\/workflow-map"/);
  assert.match(html, /name="search"/);
  assert.match(html, /name="focus"/);
  assert.match(html, /Intake &lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>|36651/);
  assert.match(html, /<svg role="img"/);
  assert.match(html, /marker-end="url\(#wf-map-direction\)"/);
  assert.match(html, /stroke-dasharray="4 4"/);
  assert.match(html, /Read the diagram as a list/);
  assert.match(html, /Outside filter/i);
  assert.match(html, /layouts are not saved/);
  assert.match(html, /<table class="data">/);
});

test('no match shows guidance rather than an empty or unauthorized diagram', () => {
  const html = render({ nodes: [], edges: [], linked: [] }, '3');
  assert.match(html, /No workflows match these filters/);
  assert.doesNotMatch(html, /<svg/);
});
