import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { identity as tr } from '../src/i18n.js';
import { NOTE_TYPE_LABELS, NOTE_TYPES } from '../src/crm/comm-rules.js';

const require = createRequire(import.meta.url);
const ejs = require(process.env.EJS_PATH || 'ejs');
const template = readFileSync(new URL('../views/tools/crm-contacts.ejs', import.meta.url), 'utf8');
const notesSection = template.match(/<section data-section="notes">[\s\S]*?<\/section>/)[0];

test('Contact note type vocabulary keeps legacy keys/default and fits the existing 12-character column', () => {
  assert.deepEqual(NOTE_TYPES, ['general', 'call', 'meeting', 'site_visit', 'email', 'text_message', 'automation']);
  assert.deepEqual(Object.keys(NOTE_TYPE_LABELS), NOTE_TYPES);
  assert.ok(NOTE_TYPES.every(key => key.length <= 12));
  assert.equal(NOTE_TYPE_LABELS.text_message, 'Text message');
});

test('Contact notes use the same labels for the picker and the saved note badges; private remains selectable', () => {
  const html = ejs.render(notesSection, {
    tr,
    x: {
      noteTypeLabels: NOTE_TYPE_LABELS, noteMax: 5000, noteHtml: () => ({ html: 'Fixture note' }), notes: [
        { id: 1, note_type: 'email', is_private: true }, { id: 2, note_type: 'text_message' },
        { id: 3, note_type: 'automation' }, { id: 4, note_type: 'site_visit' }, { id: 5, note_type: '<unexpected_type>' },
      ],
    },
    c: { id: 42 }, base: '/crm/contacts', hidden: '', fmtLocal: () => 'date',
  });
  const select = html.match(/<select name="note_type">([\s\S]*?)<\/select>/)[1];
  const options = [...select.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map(([, key, label]) => [key, label]);
  assert.deepEqual(options, Object.entries(NOTE_TYPE_LABELS));
  const badges = [...html.matchAll(/class="chip chip-muted">([^<]+)<\/span>/g)].map(([, label]) => label);
  assert.deepEqual(badges, ['Email', 'Text message', 'Automation', 'Site visit', '&lt;unexpected type&gt;']);
  assert.match(html, /name="action" value="add-note"/);
  assert.match(html, /name="is_private" value="1"/);
  assert.match(html, /class="chip chip-warn">private/);
  assert.doesNotMatch(html, /value="send"|value="share"/);
});
