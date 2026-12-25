// test/field.job-task-list.render.test.js — Roofr L5 RX-w1-33, no database: the inline task list partial
// (views/partials/field-job-task-list.ejs) and the enhancement script's syntax. The placeholder, the plain-form controls that work
// without a script, Blocking and due chips, the Hide completed toggle, escaping, and the view-only render.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';
import ejs from 'ejs';
import { identity } from '../src/i18n.js';

const task = (over = {}) => ({ id: 1, title: 'Order felt', due_at: null, completed_at: null, is_blocking: 0, assignee_name: '', parent_task_id: null, subtasks: [], ...over });
const render = (tasks, { perms, hide = false } = {}) => {
  const flat = tasks.flatMap(t => [t, ...(t.subtasks || [])]);
  const x = { tab: 'tasks', perms, tasks: { list: tasks, flat, me: 9, hide_done: hide } };
  return ejs.renderFile(path.resolve('views/partials/field-job-task-list.ejs'), { tr: identity, x, j: { id: 3 }, pid: 5, asset: p => p }, { views: [path.resolve('views')] });
};

test('the add form has the placeholder, a due date, a Blocking box and posts quick-add-task', async () => {
  const html = await render([task()]);
  assert.ok(html.includes('placeholder="What needs to get done?"'));
  assert.ok(html.includes('value="quick-add-task"') && html.includes('name="is_blocking" value="1"') && html.includes('name="due_date"'));
  assert.ok(html.includes('action="/field/job"') && html.includes('name="job_id" value="3"') && html.includes('name="project" value="5"'));
});

test('each task row has a drag handle, a checkbox, a pencil edit with Due date and Blocking, a delete, and Move buttons that are plain forms', async () => {
  const html = await render([task({ id: 1, title: 'First' }), task({ id: 2, title: 'Second', is_blocking: 1, due_at: '2020-01-02T09:00:00.000Z' })]);
  assert.equal((html.match(/class="jt-handle"/g) || []).length, 2);
  assert.equal((html.match(/value="complete-task"/g) || []).length, 2);
  assert.equal((html.match(/<details class="jt-edit">/g) || []).length, 2);
  assert.ok(html.includes('value="edit-task"') && html.includes('>Due date<') && html.includes('>Blocking<') && html.includes('name="is_blocking"'));
  assert.ok(html.includes('value="delete-task"') && html.includes('data-confirm='));
  assert.ok(html.includes('name="direction" value="down"') && html.includes('name="direction" value="up"'));
  const first = html.slice(html.indexOf('data-id="1"'), html.indexOf('data-id="2"'));
  assert.ok(!first.includes('value="up"') && first.includes('value="down"'), 'the first task has no Move up');
  const second = html.slice(html.indexOf('data-id="2"'));
  assert.ok(second.includes('value="up"') && !second.includes('value="down"'), 'the last task has no Move down');
  assert.ok(second.includes('>Blocking<') && second.includes('chip-bad') && second.includes('Due 2020-01-02'), 'Blocking chip and an overdue due chip');
  assert.ok(html.includes('<option value="1" selected>Yes</option>'), 'the pencil form shows the current Blocking value');
});

test('a completed task is unchecked by its box, has no handle or Move buttons, and carries data-done for Hide completed', async () => {
  const html = await render([task({ id: 1, title: 'Open one' }), task({ id: 2, title: 'Done one', completed_at: '2026-11-01T10:00:00.000Z' })]);
  const done = html.slice(html.lastIndexOf('<li', html.indexOf('data-id="2"')));
  assert.ok(done.includes('data-done="1"') && done.includes('jt-done'));
  assert.ok(done.includes('name="completed" value="0"') && !done.includes('jt-handle') && !done.includes('name="direction"'));
  assert.ok(html.includes('data-done="0"') && html.includes('data-top="1"'));
  assert.equal((html.match(/data-top="1"/g) || []).length, 1, 'only open top-level tasks are draggable');
});

test('Hide completed: the link turns the hidden list on with ?hide_done=1 (&amp; in the href), and the forms keep the choice', async () => {
  const tasks = [task({ id: 1 }), task({ id: 2, title: 'Done', completed_at: '2026-11-01T10:00:00.000Z' })];
  const off = await render(tasks);
  assert.ok(off.includes('>Hide completed<') && off.includes('href="/field/job?project=5&amp;job=3&amp;tab=tasks&amp;hide_done=1"'));
  assert.ok(!/class="jt-list jt-hide-done"/.test(off));
  assert.ok(!off.includes('name="hide_done"'));
  const on = await render(tasks, { hide: true });
  assert.ok(on.includes('class="jt-list jt-hide-done"') && on.includes('>Show completed<') && on.includes('href="/field/job?project=5&amp;job=3&amp;tab=tasks"'));
  assert.ok(on.includes('<input type="hidden" name="hide_done" value="1">'));
  const none = await render([task()]);
  assert.ok(!none.includes('jt-hide-link'), 'no toggle when nothing is completed');
});

test('user text is escaped; a view-only login gets the list and the checkbox but no add form, handle, pencil, Move or delete', async () => {
  const evil = await render([task({ title: '<img src=x onerror=alert(1)>', assignee_name: '<b>Bo</b>' })]);
  assert.ok(!evil.includes('<img src=x') && evil.includes('&lt;img') && !evil.includes('<b>Bo</b>'));
  const view = await render([task()], { perms: { jobs_edit: false } });
  assert.ok(view.includes('Order felt') && view.includes('value="complete-task"'));
  for (const bad of ['quick-add-task', 'edit-task', 'delete-task', 'move-task', 'reorder-tasks', 'jt-handle', 'jt-edit', 'Sortable']) assert.ok(!view.includes(bad), bad);
});

test('an empty job says so; the list only renders on the Tasks tab', async () => {
  assert.ok((await render([])).includes('No tasks on this job yet.'));
  const off = await ejs.renderFile(path.resolve('views/partials/field-job-task-list.ejs'), { x: { tab: 'overview' }, j: { id: 3 }, pid: 5, asset: p => p }, { views: [path.resolve('views')] });
  assert.equal(off.trim(), '');
});

test('the enhancement script is valid and only enhances (storage guarded, no inline handlers needed)', () => {
  const src = fs.readFileSync(path.resolve('public/field-job-tasks.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src));
  assert.ok(src.includes('try {') && src.includes('localStorage') && src.includes('jt-reorder') && src.includes('dataset.confirm'));
});
