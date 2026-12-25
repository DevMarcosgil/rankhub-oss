import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { load } from 'cheerio';

const template = readFileSync(new URL('../views/partials/tables.ejs', import.meta.url), 'utf8');
const draft = 'Verify facts first.\n</textarea><script>bad()</script>';
const render = (printMode = false) => ejs.render(template, {
  tr,
  vm: { tables: [{ title: 'Queue', columns: [{ key: 'brief', label: 'Action brief', kind: 'draft-text' }], rows: [{ title: 'Improve service page', brief: draft }] }] },
  toolPath: () => '/seo/ai-optimizer', toolkit: { key: 'seo' }, tool: { slug: 'ai-optimizer' },
  query: {}, input: {}, project: null, fmt: String, icon: () => '', printMode,
});

test('optimizer brief disclosure is usable and escapes pasted evidence', () => {
  const $ = load(render());
  assert.equal($('td details > summary').text(), 'Open draft brief');
  const field = $('textarea[readonly]');
  assert.equal(field.val(), draft);
  assert.equal($(`label[for="${field.attr('id')}"]`).text(), 'Draft brief for Improve service page');
  assert.equal($('script').length, 0);
});

test('print renders escaped draft text without an interactive field', () => {
  const $ = load(render(true));
  assert.equal($('textarea').length, 0);
  assert.equal($('script').length, 0);
  assert.equal($('td').text(), draft);
});
