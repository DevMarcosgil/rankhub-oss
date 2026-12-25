// test/crm.workflow-g.pure.test.js - lane G (workflow stats, error alerts, copy steps): the pure rules. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { narrateTrigger, filterPhrase, cleanEmails } from '../src/crm/workflow-g.js';
import { copyPlan } from '../src/crm/workflow-g-ops.js';

test('narrateTrigger: plain words for a trigger and its filters', () => {
  assert.equal(narrateTrigger('', {}), 'No trigger chosen yet: nothing starts this workflow.');
  assert.equal(narrateTrigger('Contact tag', {}), 'Starts when: Contact tag. Every time it happens.');
  assert.equal(narrateTrigger('Contact tag', { tag: 'vip|hot', change: 'added' }), 'Starts when: Contact tag, and only when tag is vip or hot, and change is added.');
  assert.equal(filterPhrase('days', '3'), 'at least 3 days');
  assert.equal(filterPhrase('rating_min', '4'), 'rating is at least 4');
  assert.equal(filterPhrase('keyword', 'roof|leak'), 'the text mentions roof or leak');
  assert.equal(filterPhrase('tag', ''), '');
});

test('cleanEmails: lower-cased, de-duplicated, bad addresses named, at most ten', () => {
  assert.deepEqual(cleanEmails('Office@X.com, office@x.com; est@y.org\nfoo@z.io').emails, ['office@x.com', 'est@y.org', 'foo@z.io']);
  assert.deepEqual(cleanEmails('').emails, []);
  assert.match(cleanEmails('nope').error, /nope is not an email address/);
  assert.match(cleanEmails(Array.from({ length: 11 }, (_, i) => `u${i}@x.com`).join(',')).error, /up to 10/);
});

test('copyPlan: fresh ids, pointers rewired inside the copy, outside pointers become end', () => {
  const src = { steps: [
    { id: 'a', type: 'if_else', config: { field: 'tag', op: 'has', then: 'b', else: 'x' } },
    { id: 'b', type: 'add_contact_tag', config: { tag: 't' } },
    { id: 'x', type: 'add_note', config: { body: 'n' } },
    { id: 'g', type: 'go_to', config: { target: 'x' } },
  ] };
  const { copies, map } = copyPlan(src, ['a', 'b', 'g'], new Set(['cp1', 'q']));
  assert.deepEqual(Object.values(map).sort(), ['cp2', 'cp3', 'cp4']); // cp1 is taken
  const byOld = Object.fromEntries(copies.map((c, i) => [['a', 'b', 'g'][i], c]));
  assert.equal(byOld.a.config.then, map.b);
  assert.equal(byOld.a.config.else, 'end', 'x was not copied: the arm ends, it does not fall through to the other copies');
  assert.equal(byOld.a.next, map.b);
  assert.equal(byOld.b.next, 'end', 'its source successor x was not copied');
  assert.equal(byOld.g.config.target, 'end');
  assert.equal(src.steps[0].id, 'a', 'the source is untouched');
});

test('copyPlan: an If/Else whose Yes arm left the copy ends that arm instead of running the No arm steps', () => {
  const src = { steps: [
    { id: 's1', type: 'if_else', config: { field: 'tag', op: 'has', then: 's5', else: 's2' } },
    { id: 's2', type: 'draft_sms', config: { body: 'hi' } },
    { id: 's5', type: 'draft_email', config: { body: 'hello' } },
  ] };
  const { copies } = copyPlan(src, ['s1', 's2'], new Set());
  assert.equal(copies[0].config.then, 'end'); assert.equal(copies[0].config.else, 'cp2');
  // an arm that was empty (fell through to the next step in the source) is written out
  const src2 = { steps: [{ id: 'a', type: 'if_else', config: { field: 'tag', op: 'has' } }, { id: 'b', type: 'add_note', config: { body: 'n' } }] };
  const p2 = copyPlan(src2, ['a'], new Set());
  assert.equal(p2.copies[0].config.then, 'end'); assert.equal(p2.copies[0].config.else, 'end');
  // a router: a rule that is on and an uncopied default
  const src3 = { steps: [{ id: 'r', type: 'router', config: { r1_field: 'tag', r1_then: 'x', else: 'y' } }, { id: 'x', type: 'add_note', config: {} }, { id: 'y', type: 'add_note', config: {} }] };
  const p3 = copyPlan(src3, ['r', 'x'], new Set());
  assert.equal(p3.copies[0].config.r1_then, 'cp2'); assert.equal(p3.copies[0].config.else, 'end');
  // a timed wait
  const src4 = { steps: [{ id: 'w', type: 'wait', config: { timeout_to: 'z' } }, { id: 'z', type: 'add_note', config: {} }] };
  assert.equal(copyPlan(src4, ['w'], new Set()).copies[0].config.timeout_to, 'end');
});

test('copyPlan: an AI step keeps no pointer into the source (default_to, choices and intents lines)', () => {
  const src = { steps: [
    { id: 'task', type: 'ai_decision_maker', config: { question: 'q', choices: 'yes=mail\nno=text\nlater=end\nmaybe', default_to: 'wait' } },
    { id: 'mail', type: 'draft_email', config: {} },
    { id: 'text', type: 'draft_sms', config: {} },
    { id: 'wait', type: 'wait', config: {} },
    { id: 'i', type: 'ai_intent_detection', config: { intents: 'book=mail\nstop=text', default_to: 'text' } },
  ] };
  const { copies, map } = copyPlan(src, ['task', 'mail', 'i'], new Set());
  const ai = copies[0].config;
  assert.equal(ai.choices, `yes=${map.mail}\nno=end\nlater=end\nmaybe`);
  assert.equal(ai.default_to, 'end');
  assert.equal(copies[2].config.intents, `book=${map.mail}\nstop=end`);
  assert.equal(copies[2].config.default_to, 'end');
});

test('copyPlan: Split (A/B) and the WhatsApp check are drawn like If/Else, so an empty arm is written out as end too', () => {
  for (const type of ['split_a_b', 'whatsapp_window_check']) {
    const src = { steps: [{ id: 'a', type, config: {} }, { id: 'b', type: 'add_note', config: { body: 'n' } }] };
    const { copies } = copyPlan(src, ['a'], new Set());
    assert.equal(copies[0].config.then, 'end', type); assert.equal(copies[0].config.else, 'end', type);
  }
});

test('copyPlan: a lane F loop gets its body and done pointers rewired (a send step keeps its body text)', () => {
  const src = { steps: [
    { id: 'l', type: 'loop', config: { mode: 'range', from: '1', to: '3', body: 'n', done: 'z' } },
    { id: 'n', type: 'draft_sms', config: { body: 'n' } },
    { id: 'g', type: 'go_to', config: { target: 'l' } },
    { id: 'z', type: 'add_note', config: { body: 'z' } },
  ] };
  const { copies, map } = copyPlan(src, ['l', 'n', 'g'], new Set(['n', 'z']));
  assert.equal(copies[0].config.body, map.n); assert.equal(copies[0].config.done, 'end');
  assert.equal(copies[1].config.body, 'n'); // message text, not a pointer
  assert.equal(copies[2].config.target, map.l);
  // an empty arm (the next step in the source list) is written out
  const p2 = copyPlan({ steps: [{ id: 'l', type: 'loop', config: { mode: 'list', items: 'a,b' } }, { id: 'x', type: 'add_note', config: {} }] }, ['l'], new Set());
  assert.equal(p2.copies[0].config.body, 'end'); assert.equal(p2.copies[0].config.done, 'end');
});
