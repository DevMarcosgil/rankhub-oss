// classifyEmail: placeholder and fake addresses become no email, with a reason staff can read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEmail, PLACEHOLDER_LOCAL_PARTS, recordPlaceholderIfNeeded } from '../src/crm/placeholder-email.js';

const cases = [
  // valid
  ['ada@acmeroofing.example', { email: 'ada@acmeroofing.example', reason: null }],
  ['  Ada+Roof@acmeroofing.example  ', { email: 'ada+roof@acmeroofing.example', reason: null }],
  ['first.last@sub.acmeroofing.example', { email: 'first.last@sub.acmeroofing.example', reason: null }],
  // empty
  [null, { email: null, reason: 'empty' }],
  [undefined, { email: null, reason: 'empty' }],
  ['', { email: null, reason: 'empty' }],
  ['   ', { email: null, reason: 'empty' }],
  // invalid syntax
  ['not-an-email', { email: null, reason: 'invalid' }],
  ['a@b@c.com', { email: null, reason: 'invalid' }],
  ['@acmeroofing.example', { email: null, reason: 'invalid' }],
  ['ada@', { email: null, reason: 'invalid' }],
  ['ada @acmeroofing.example', { email: null, reason: 'invalid' }],
  // reserved example domains
  ['ada@example.com', { email: null, reason: 'reserved_domain' }],
  ['ada@EXAMPLE.COM', { email: null, reason: 'reserved_domain' }],
  ['ada@example.net', { email: null, reason: 'reserved_domain' }],
  ['ada@example.org', { email: null, reason: 'reserved_domain' }],
  ['ada@foo.example.com', { email: null, reason: 'reserved_domain' }],
  // reserved TLDs
  ['ada@roof.example', { email: null, reason: 'reserved_domain' }],
  ['ada@roof.test', { email: null, reason: 'reserved_domain' }],
  ['ada@roof.invalid', { email: null, reason: 'reserved_domain' }],
  ['ada@office.localhost', { email: null, reason: 'reserved_domain' }],
  ['ada@localhost', { email: null, reason: 'reserved_domain' }],
  // placeholder local parts
  ['test@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['TEST@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['none@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['noemail@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['no-email@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['na@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['n/a@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['null@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['noreply@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['NOREPLY@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['no-reply@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['donotreply@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  ['DO-NOT-REPLY@acmeroofing.example', { email: null, reason: 'placeholder_local' }],
  // a real local part that only contains those words stays
  ['testing@acmeroofing.example', { email: 'testing@acmeroofing.example', reason: null }],
  ['ada.test@acmeroofing.example', { email: 'ada.test@acmeroofing.example', reason: null }],
  ['noreplys@acmeroofing.example', { email: 'noreplys@acmeroofing.example', reason: null }],
];

for (const [input, expected] of cases) {
  test(`classifyEmail(${JSON.stringify(input)}) → ${expected.reason || expected.email}`, () => {
    assert.deepEqual(classifyEmail(input), expected);
  });
}

test('the placeholder local-part list is explicit and reviewable', () => {
  assert.deepEqual([...PLACEHOLDER_LOCAL_PARTS].sort(), ['do-not-reply', 'donotreply', 'n/a', 'na', 'no-email', 'no-reply', 'noemail', 'none', 'noreply', 'null', 'test']);
});

test('a configured dummy or internal domain is stored as no email', () => {
  assert.deepEqual(
    classifyEmail('ada@dummy.internal', { dummyDomains: ['dummy.internal', 'mail.rankhub.local'] }),
    { email: null, reason: 'dummy_domain' },
  );
  assert.deepEqual(
    classifyEmail('ada@mail.rankhub.local', { dummyDomains: ['dummy.internal', 'mail.rankhub.local'] }),
    { email: null, reason: 'dummy_domain' },
  );
  assert.deepEqual(
    classifyEmail('ada@acmeroofing.example', { dummyDomains: ['dummy.internal'] }),
    { email: 'ada@acmeroofing.example', reason: null },
  );
});

test('a failing reason note never throws, so the lead in the same transaction is not dropped', async () => {
  const scope = { workspaceId: 1, projectId: 2, userId: null };
  const classified = { email: null, reason: 'reserved_domain' };
  const calls = [];
  await recordPlaceholderIfNeeded({ run: async (sql, args) => { calls.push(args); } }, scope, 5, classified, 'a@example.com');
  assert.equal(calls.length, 1, 'the note is written when the database works');
  assert.deepEqual(calls[0].slice(0, 5), [1, 2, null, 'contact.email_placeholder', 5]);
  await assert.doesNotReject(recordPlaceholderIfNeeded({ run: async () => { throw new Error('deadlock'); } }, scope, 5, classified, 'a@example.com'));
  const none = [];
  await recordPlaceholderIfNeeded({ run: async (sql, args) => { none.push(args); } }, scope, 5, { email: 'a@b.com', reason: null }, 'a@b.com');
  assert.equal(none.length, 0, 'a kept address writes no note');
});
