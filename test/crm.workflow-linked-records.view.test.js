import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {identity} from '../src/i18n.js';

const ejs = createRequire(import.meta.url)('ejs');
const filename = fileURLToPath(new URL('../views/tools/crm-objects.ejs', import.meta.url));
const template = readFileSync(filename, 'utf8');
const home = {id: 10, object_key: 'property', singular: 'Property', plural: 'Properties', name_label: 'Name'};
const visit = {id: 11, object_key: 'visit', singular: 'Visit', plural: 'Visits'};
const archived = {id: 12, object_key: 'archived-visit', singular: 'Old visit', archived_at: '2026-11-20'};
const meta = {id: 21, name: 'Subject property', values: {}, links: []};
function render(record = meta, canManage = false) {
  return ejs.render(template, {
    tr: identity,
    vm: {state: 'ok', extra: {type: home, types: [home, visit, archived], tab: 'records', canManage,
      records: [], fields: [], record, activityRules: []}},
    project: {id: 71},
    query: {},
    asset: name => name,
  }, {filename, includer: () => ({template: '<%# External partial omitted in this focused render. %>'})});
}
const panel = html => html.match(/<section\b[^>]*data-workflow-linked-records[^>]*>[\s\S]*?<\/section>/)?.[0];

test('omits the panel if the existing feature-gated model field is absent', () => {
  assert.equal(panel(render()), undefined);
  assert.equal(panel(render(meta, true)), undefined);
  assert.equal(panel(render(null)), undefined);
});

test('links the scoped active related record from a read-only panel and escapes its name', () => {
  for (const canManage of [false, true]) {
    const shown = panel(render({...meta, linked_records: [
      {id: 31, type_id: 11, name: 'Sample <visit>'},
      {id: 32, type_id: 99, name: 'Not in the visible type list'},
      {id: 33, type_id: 12, name: 'An archived type'},
      {id: 'bad', type_id: 11, name: 'Invalid record id'},
    ]}, canManage));
    assert.match(shown, /href="\/crm\/objects\?project=71&amp;type=visit&amp;record=31"/);
    assert.match(shown, /Visit: Sample &lt;visit&gt;/);
    assert.doesNotMatch(shown, /Not in the visible type list|An archived type|Invalid record id|<form\b|<button\b|<input\b/);
  }
});

test('explains an empty existing association list without implying the flag is off', () => {
  assert.match(panel(render({...meta, linked_records: []})), /No active workflow-linked records to show/);
});
