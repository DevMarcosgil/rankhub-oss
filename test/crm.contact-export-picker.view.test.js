import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { load } from 'cheerio';

const template = readFileSync(new URL('../views/partials/contact-people.ejs', import.meta.url), 'utf8');
const people = [{ id: 71, name: 'Synthetic A"><img src=x>', first_name: 'Synthetic' }, { id: 72, name: 'Synthetic B' }];
const columns = [{ key: 'name', label: 'Name' }, { key: 'email2', label: 'Second email' }];

function render(patch = {}) {
  return load(ejs.render(template, {
    tr,
    base: '/crm/contacts', pid: 7, fmt: () => '',
    x: {
      people, peopleTypes: { system: ['Customer'], custom: [] }, peopleFilter: { type: 'Customer', search: 'R&D' },
      listColumns: [['name', 'Name']], rowActions: () => [], contactExportColumns: columns, ...patch,
    },
  }));
}

test('By type export form submits selected row IDs and approved fields with its project and filters', () => {
  const $ = render();
  const form = $('#contact-picked-export');
  assert.equal(form.attr('action'), '/crm/export/contacts-picked.csv');
  assert.equal(form.attr('method'), 'get');
  assert.deepEqual(Object.fromEntries(['selected', 'project', 'type', 'search'].map(k => [k, form.find(`[name="${k}"]`).val()])), {
    selected: '1', project: '7', type: 'Customer', search: 'R&D',
  });
  assert.deepEqual($('[name="ids"]').map((_, el) => [$(el).val(), $(el).attr('form')]).get(), [
    '71', 'contact-picked-export', '72', 'contact-picked-export',
  ]);
  assert.equal($('[name="ids"][checked]').length, 0);
  assert.equal(form.find('[name="cols"][checked]').val(), 'name');
  assert.equal(form.find('[name="cols"][value="email2"][checked]').length, 0);
});

test('contact names are escaped in selection labels; missing flag or rows remove the picker only', () => {
  const $ = render();
  assert.equal($('img').length, 0);
  assert.equal($('[name="ids"]').first().attr('aria-label'), 'Select Synthetic A"><img src=x> for CSV export');
  for (const patch of [{ contactExportColumns: null }, { people: [] }]) {
    const off = render(patch);
    assert.equal(off('#contact-picked-export, input[name=ids]').length, 0);
    assert.equal(off('a[href*="contacts-typed.csv"]').length, 1, 'legacy export remains available');
  }
});
