import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { load } from 'cheerio';
import { attachmentLinks, cardPreview, changedFields, createSaver } from '../public/notes.js';
import { appOf } from '../src/ia.js';
import { identity } from '../src/i18n.js';

const render = (locals = {}) => ejs.renderFile('views/notes.ejs', {
  tr: identity, asset: path => path, auth: { workspace: { id: 3 }, user: { id: 6 } },
  notesJob: null, notesCanEdit: true, notesMaxImportBytes: 128 * 1024 ** 2, ...locals,
});

test('personal notebook exposes a quick capture, search and Keep import', async () => {
  assert.equal(appOf('/notes', 'field'), 'notes');
  const $ = load(await render());
  assert.equal($('[data-notebook]').attr('data-api'), '/api/v1/notes');
  assert.equal($('#notes-search').attr('type'), 'search');
  assert.equal($('#notes-import input[type=file]').length, 1);
  assert.equal($('#notes-compose').length, 1);
});

test('a read-only job notebook keeps its project scope and hides personal import and editing', async () => {
  const $ = load(await render({ notesJob: { id: 42, projectId: 7, label: '<private address>', canEdit: false }, notesCanEdit: false }));
  assert.equal($('[data-notebook]').attr('data-api'), '/api/v1/field/jobs/42/notes?project=7');
  assert.equal($('#notes-import, #notes-compose').length, 0);
  assert.ok($('#note-body').is('[readonly]'));
  assert.equal($('[data-notebook]').find('private').length, 0);
});

// Direct EJS renders bypass the default translation helper supplied by src/app.js.
const switcher = async (options = {}) => load(await ejs.renderFile('views/partials/app-switcher.ejs', {
  APPS: ['field'], app: 'notes', appLabels: { field: 'Field' }, apps: new Set(['field']),
  appAvailable: () => true, appHome: () => '/field/board', auth: {}, canUseNotes: () => true,
  tr: identity, ...options,
}));

test('desktop and mobile switchers mark Notes active only for an eligible login', async () => {
  const allowed = await switcher();
  const denied = await switcher({ canUseNotes: () => false });
  assert.equal(allowed('a[href="/notes"][aria-current=page]').length, 2);
  assert.equal(denied('a[href="/notes"]').length, 0);
  for (const menu of ['.app-pills', '.app-menu-list']) {
    assert.equal(allowed(menu + ' a[href="/notes"][aria-current=page]').length, 1);
    assert.equal(allowed(menu + ' [aria-current=page]').length, 1);
  }
  assert.equal(allowed('[data-app-games]').length, 0);
});

test('both switchers use translated Home and Games labels and mark only the current destination', async () => {
  const route = '/ros/learn?project=7';
  const trainingTools = [{ id: 'play-learn', route }];
  const tr = label => '[' + label + ']';
  for (const classicTraining of [false, true]) {
    const currentPath = classicTraining ? '/ros/learn' : '/overview';
    const $ = await switcher({ app: 'field', currentPath, classicTraining, trainingTools, tr });
    const label = classicTraining ? '[Games]' : '[Home]';
    assert.equal($('.app-menu-name').text(), label);
    for (const menu of ['.app-pills', '.app-menu-list']) {
      assert.equal($(menu + ' a[href="/overview"]').text(), '[Home]');
      assert.equal($(menu + ' [data-app-games]').attr('href'), route);
      assert.equal($(menu + ' [data-app-games]').text(), '[Games]');
      const active = $(menu + ' [aria-current=page]');
      assert.equal(active.length, 1);
      assert.equal(active.text(), label);
    }
  }
});

test('after a lost create response, retry replays the same create before applying newer edits', async () => {
  let body = 'Original';
  const calls = [];
  const saver = createSaver({ read: () => ({ body }), delay: 60_000,
    write: async (note, fields) => {
      calls.push([note?.id, fields.body]);
      if (calls.length === 1) throw new Error('Lost response');
      return { id: 'same-note', revision: 'current', ...fields };
    },
  });
  saver.change();
  assert.equal(await saver.flush(), false);
  body = 'Updated during recovery';
  saver.change();
  assert.equal(await saver.flush(), true);
  assert.deepEqual(calls, [[undefined, 'Original'], [undefined, 'Original'], ['same-note', 'Updated during recovery']]);
  assert.equal(saver.dirty(), false);
});

test('a replayed create cannot overwrite another edit that happened after the lost response', async () => {
  let body = 'Original';
  let calls = 0;
  let lastState;
  const saver = createSaver({ read: () => ({ body }), delay: 60_000, onState: state => { lastState = state; },
    write: async () => {
      if (++calls === 1) throw new Error('Lost response');
      return { id: 'same-note', revision: 'new-revision', body: 'Edited from another device' };
    },
  });
  saver.change();
  assert.equal(await saver.flush(), false);
  body = 'My unsaved change';
  saver.change();
  assert.equal(await saver.flush(), false);
  assert.equal(lastState, 'conflict');
  assert.equal(saver.dirty(), true);
  assert.equal(calls, 2, 'the replay must never be followed by a PATCH against the other editor’s revision');
});

test('the user can correct a rejected new note without resending the invalid capture', async () => {
  let body = 'Rejected content';
  const calls = [];
  const saver = createSaver({ read: () => ({ body }), delay: 60_000, write: async (note, fields) => {
    calls.push(fields.body);
    if (fields.body === 'Rejected content') throw Object.assign(new Error('Invalid'), { status: 400 });
    return { ...fields, id: 'new-note', revision: '1' };
  } });
  saver.change();
  assert.equal(await saver.flush(), false);
  body = 'Corrected content';
  saver.change();
  assert.equal(await saver.flush(), true);
  assert.deepEqual(calls, ['Rejected content', 'Corrected content']);
});

test('autosave sends the first edit once, then sends changes made in flight against its returned revision', async () => {
  let title = 'First';
  const calls = [];
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const saver = createSaver({
    read: () => ({ title }), delay: 60_000,
    write: async (note, fields) => {
      calls.push([note?.revision, fields.title]);
      if (calls.length === 1) await first;
      return { id: 'saved', revision: String(calls.length) };
    },
  });
  saver.change();
  const saving = saver.flush();
  title = 'Second';
  saver.change();
  release();
  assert.equal(await saving, true);
  assert.deepEqual(calls, [[undefined, 'First'], ['1', 'Second']]);
  assert.equal(saver.dirty(), false);
});

test('a conflict suspends autosave and preserves the draft for recovery', async () => {
  let called = 0;
  const saver = createSaver({
    note: { id: 'zettel', revision: 'old' }, read: () => ({ body: 'My edit' }), delay: 60_000,
    write: async () => { called++; throw Object.assign(new Error('Conflict'), { status: 409 }); },
  });
  saver.change();
  assert.equal(await saver.flush(), false);
  saver.change();
  assert.equal(await saver.flush(), false);
  assert.equal(saver.dirty(), true);
  assert.equal(called, 1);
  saver.dispose();
});

test('Keep downloads link only to files belonging to the open personal note', () => {
  const name = 'e'.repeat(64) + '.jpg';
  const id = '20261129131022-' + 'a'.repeat(24);
  const note = { id, attachments: [{ name, label: 'Kitchen roof.jpg' }, { name: '../another.pdf', label: 'Outside' }] };
  const scope = { api: '/api/v1/notes', workspace: '2', user: '7' };
  assert.deepEqual(attachmentLinks(note, scope), [
    { href: '/api/v1/notes/' + id + '/attachments/' + name + '?workspace=2&user=7', label: 'Kitchen roof.jpg' },
  ]);
  assert.deepEqual(attachmentLinks(note, { ...scope, api: '/api/v1/field/jobs/1/notes?project=2' }), []);
  assert.deepEqual(attachmentLinks({ ...note, id: '../other-note' }, scope), []);
});

test('card preview renders checklist states and Keep attachment labels while preserving editable Markdown', () => {
  const name = 'd'.repeat(64) + '.jpg';
  const body = '## Visit\n- [ ] Check flashing\n- [x] Call crew\n\n## Attachments\n\n![[Daily/2/7/attachments/' + name + ']]';
  const note = { body, attachments: [{ name, label: 'Chimney.jpg' }] };
  assert.deepEqual(cardPreview(note), { text: 'Visit\n☐ Check flashing\n☑ Call crew', files: '1 attachment · Chimney.jpg' });
  assert.equal(note.body, body);
  assert.deepEqual(cardPreview({ body: '', attachments: [{ name }, { name: 'a'.repeat(64) + '.pdf' }] }),
    { text: '', files: '2 attachments' });
  assert.deepEqual(cardPreview({ body: 'Text only' }), { text: 'Text only', files: '' });
});

test('edits to imported notes send only modified fields, including after an in-flight save', async () => {
  const title = 'Long title '.repeat(70);
  const body = 'x'.repeat(250001);
  const draft = { title, body, pinned: false, archived: false, tags: ['keep'] };
  const existing = { ...draft, id: 'existing', revision: '1' };
  const calls = [];
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const saver = createSaver({ note: existing, read: note => changedFields(note, draft), delay: 60_000,
    write: async (note, fields) => {
      calls.push({ ...fields, revision: note.revision });
      if (calls.length === 1) await delayed;
      return { ...note, ...fields, revision: String(calls.length + 1) };
    },
  });
  assert.equal(changedFields(existing, draft), null);
  draft.pinned = true;
  saver.change();
  const saving = saver.flush();
  draft.archived = true;
  saver.change();
  release();
  assert.equal(await saving, true);
  assert.deepEqual(calls, [{ pinned: true, revision: '1' }, { archived: true, revision: '2' }]);
});
