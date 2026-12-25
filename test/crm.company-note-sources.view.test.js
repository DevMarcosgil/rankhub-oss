import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';

const filename = fileURLToPath(new URL('../views/partials/record-panel-w14.ejs', import.meta.url));

function render(kind, notesSource) {
  const p = { id: 6, position: 1, total: 1, counts: {}, notes: [], notesSource };
  return ejs.renderFile(filename, {
    tr,
    p, kind, base: `/crm/${kind === 'company' ? 'companies' : 'objects'}`,
    pid: 8, hidden: '', idField: `${kind}_id`, tab: 'notes', hideEmpty: false,
    qs: () => '#', keepQuery: { [kind]: p.id }, notesSearch: 'roof',
  });
}

test('company Notes search keeps its source selection and explains an empty result', async () => {
  const html = await render('company', 'associated');
  assert.match(html, /name="notes_source"/);
  assert.match(html, /name="company" value="6"/);
  assert.match(html, /name="notes_search" value="roof"/);
  assert.match(html, /value="associated" selected/);
  assert.match(html, /No notes match these filters/);
  assert.doesNotMatch(await render('company', null), /name="notes_source"/);
  assert.doesNotMatch(await render('record', undefined), /name="notes_source"/);
});
