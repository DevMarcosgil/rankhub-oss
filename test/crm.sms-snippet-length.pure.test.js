import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';

const script = readFileSync(new URL('../public/snippet-sms-length.js', import.meta.url), 'utf8');

function editor(channelValue = 'sms', initial = '') {
  const attrs = new Map();
  const handlers = new Map();
  const channel = { value: channelValue, addEventListener: (event, cb) => handlers.set(event, cb) };
  const body = {
    value: initial,
    addEventListener: (event, cb) => handlers.set(event, cb),
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: name => attrs.delete(name),
  };
  const panel = { hidden: true };
  const result = { textContent: '' };
  const selectors = new Map([['[data-sms-length]', panel], ['[data-sms-length-result]', result]]);
  const form = { elements: { channel, body }, querySelector: key => selectors.get(key) };
  runInNewContext(script, { document: { querySelectorAll: () => [form] } });
  return { attrs, panel, result, edit: value => { body.value = value; handlers.get('input')(); },
    switchTo: value => { channel.value = value; handlers.get('change')(); } };
}

test('shows a live estimate for SMS only, including existing text and cleared drafts', () => {
  const form = editor('email', 'hey');
  assert.equal(form.panel.hidden, true);
  form.switchTo('sms');
  assert.equal(form.panel.hidden, false);
  assert.equal(form.attrs.get('aria-describedby'), 'snippet-sms-length-note');
  assert.match(form.result.textContent, /^3 characters · estimated 1 SMS segment \(GSM-7\)$/);
  form.edit('');
  assert.match(form.result.textContent, /^0 characters · estimated 0 SMS segments/);
  form.switchTo('whatsapp');
  assert.equal(form.panel.hidden, true);
  assert.equal(form.attrs.has('aria-describedby'), false);
  assert.equal(form.result.textContent, '');
});

test('counts standard GSM and escape characters at single and multipart boundaries', () => {
  const form = editor();
  for (const [value, segments] of [['a'.repeat(160), 1], ['é'.repeat(161), 2], ['^'.repeat(80), 1],
    ['€'.repeat(81), 2], ['a'.repeat(306), 2], ['a'.repeat(152) + '^' + 'a'.repeat(152), 3]]) {
    form.edit(value);
    assert.match(form.result.textContent, new RegExp(`estimated ${segments} SMS segments? \\(GSM-7\\)$`));
  }
});

test('accounts for Unicode, composed emoji, and surrogate pairs', () => {
  const form = editor();
  for (const [value, count, segments] of [['‘'.repeat(70), 70, 1], ['‘'.repeat(71), 71, 2],
    ['🙂'.repeat(35), 35, 1], ['🙂'.repeat(36), 36, 2], ['🙂'.repeat(67), 67, 3], ['👩‍🔧', 1, 1]]) {
    form.edit(value);
    assert.match(form.result.textContent, new RegExp(`^${count} characters? · estimated ${segments} SMS segments? \\(Unicode\\)$`));
  }
});

test('renders the counter only with the existing editable Snippets form', async () => {
  const filename = new URL('../views/partials/inbox-w21-snippets.ejs', import.meta.url).pathname;
  const template = { id: 5, name: 'Snippet', channel: 'sms', body: '{{contact.first_name}} 🙂', revision: 2 };
  const locals = { tr, base: '/crm/conversations', pid: 1, hidden: '', qs: x => new URLSearchParams(x), asset: path => path,
    x: { allTemplates: [template], templates: [template], editing: 5, folders: [], role: 'member' } };
  const html = await ejs.renderFile(filename, locals);
  assert.match(html, /data-sms-snippet-editor/);
  assert.match(html, /data-sms-length hidden/);
  assert.match(html, /role="status" data-sms-length-result/);
  assert.match(html, /before merge fields are filled in/);
  assert.match(html, /src="\/static\/snippet-sms-length\.js" defer/);
  assert.match(html, /name="action" value="save-template"/);
  assert.match(html, /\{\{contact\.first_name\}\} 🙂/);
  const viewer = await ejs.renderFile(filename, { ...locals, x: { ...locals.x, role: 'viewer' } });
  assert.doesNotMatch(viewer, /data-sms-length|snippet-sms-length\.js|value="save-template"/);
});
