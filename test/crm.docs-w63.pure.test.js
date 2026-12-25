// test/crm.docs-w63.pure.test.js - no database. GHL parity W6.3 documents and contracts: signature types, the signer's text and wording, content
// library blocks, deal tokens, the public link shape, the workflow step fields, and the new tool actions' places. Names are fixtures.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const cw = await import('../src/crm/contract-w63.js');
const { signingText } = await import('../src/crm/contracts.js');
const { isPublicPath } = await import('../src/security.js');
const wf = await import('../src/crm/pay-workflow.js');

// ---------- D-A1-141: signature types ----------
test('modes: draw, type or both; empty and unknown are refused; both is the default', () => {
  assert.equal(cw.normalizeModes('draw,type'), 'draw,type');
  assert.equal(cw.normalizeModes(['type', 'draw']), 'draw,type', 'order is fixed');
  assert.equal(cw.normalizeModes('both'), 'draw,type');
  assert.equal(cw.normalizeModes(' Type '), 'type');
  assert.equal(cw.normalizeModes('draw draw'), 'draw');
  assert.throws(() => cw.normalizeModes(''), /at least one/);
  assert.throws(() => cw.normalizeModes('upload'), /not a signature type/);
  assert.deepEqual(cw.modesOf(null), ['draw', 'type']);
  assert.deepEqual(cw.modesOf('type'), ['type']);
});
test('a drawn-only contract refuses a typed signature, a typed-only one refuses a drawing', () => {
  assert.equal(cw.methodFor('draw,type', true), 'draw');
  assert.equal(cw.methodFor('draw,type', false), 'type');
  assert.equal(cw.methodFor('draw', true), 'draw');
  assert.throws(() => cw.methodFor('draw', false), /Draw your signature/);
  assert.equal(cw.methodFor('type', false), 'type');
  assert.throws(() => cw.methodFor('type', true), /Drawing is turned off/);
});
test('the certificate says how it was signed, and an older contract keeps its old words', () => {
  assert.match(signingText(''), /Drawn signature.*business device/);
  assert.match(signingText(null), /Drawn signature.*business device/);
  assert.match(signingText('type'), /^Typed name.*business device/);
  assert.match(signingText('draw_link'), /Drawn signature.*signing link/);
  assert.match(signingText('type_link'), /^Typed name.*signing link/);
});

// ---------- GHL-198 / D-A1-138: wording ----------
const vars = { first_name: 'Pat', title: 'Service agreement', business: 'CPS Kentucky', link: 'https://example.com/ct/abc', expires: '2026-12-01' };
test('wording: the built-in text, a custom text, and a marker with no value', () => {
  const e = cw.composeText({}, 'email', vars);
  assert.equal(e.subject, 'Please sign: Service agreement');
  assert.match(e.text, /Hello Pat,/); assert.match(e.text, /https:\/\/example\.com\/ct\/abc/); assert.match(e.text, /until 2026-12-01/);
  const c = cw.composeText({ email_subject: 'Sign {title} for {business}', email_body: 'Hi {first_name} {unknown} {link}' }, 'email', vars);
  assert.equal(c.subject, 'Sign Service agreement for CPS Kentucky'); assert.equal(c.text, 'Hi Pat  https://example.com/ct/abc');
  assert.equal(cw.composeText({}, 'sms', vars), 'Pat, CPS Kentucky sent you "Service agreement" to sign. Open it here: https://example.com/ct/abc');
  assert.equal(cw.composeText({ sms_body: '  {first_name}:\n{link}  ' }, 'sms', vars), 'Pat: https://example.com/ct/abc');
  const w = cw.composeText({}, 'warn', vars);
  assert.match(w.subject, /expires 2026-12-01/); assert.match(w.text, /stops working on 2026-12-01/);
});
test('wording: a value with braces or a line break never opens a marker or a header', () => {
  const evil = cw.composeText({ email_body: '{first_name}|{title}' }, 'email', { ...vars, first_name: '{link}', title: 'A {{custom.x}}\r\nBcc: x@example.com' });
  assert.equal(evil.text, 'link|A custom.x\r\nBcc: x@example.com', 'braces are dropped from values');
  assert.equal(/[\r\n]/.test(cw.composeText({ email_subject: '{title}' }, 'email', { ...vars, title: 'a\r\nBcc: x@example.com' }).subject), false, 'a subject is one line');
});

// ---------- D-A1-142: library blocks ----------
test('block markers are found by name, with spaces allowed inside the braces', () => {
  assert.deepEqual(cw.blockNames('a {{block:Payment terms}} b {{ block:Warranty }} c {{block:Payment terms}} {{block:bad!}}'), ['Payment terms', 'Warranty', 'Payment terms']);
  assert.deepEqual(cw.blockNames('no markers {{contact.name}}'), []);
});
test('blocks are filled in once, never twice; an unknown name is refused; the result is capped', async () => {
  const db = { all: async (sql, args) => { assert.match(sql, /workspace_id=\? AND project_id=\? AND archived_at IS NULL/); assert.deepEqual(args.slice(0, 2), [1, 2], 'workspace and project first'); return [{ name: 'Payment terms', body: 'Net 30. {{contact.name}} {{block:Warranty}}' }, { name: 'Warranty', body: '10 years.' }]; } };
  const scope = { workspaceId: 1, projectId: 2 };
  assert.equal(await cw.expandBlocks(db, scope, 'A {{block:payment terms}} B {{block:Warranty}}'), 'A Net 30. {{contact.name}} {{block:Warranty}} B 10 years.', 'case-insensitive; a block inside a block is left as text, not expanded again');
  await assert.rejects(() => cw.expandBlocks(db, scope, '{{block:Missing}}'), /no block called "Missing"/);
  assert.equal(await cw.expandBlocks(db, scope, 'plain'), 'plain');
  const big = { all: async () => [{ name: 'Big', body: 'x'.repeat(5000) }] };
  await assert.rejects(() => cw.expandBlocks(big, scope, Array(12).fill('{{block:Big}}').join('')), /longer than 50000/);
});

// ---------- D-A1-143: deal tokens ----------
test('deal tokens fill from the deal, fall back to the default text, and defang braces in values', () => {
  const d = { title: 'Reroof 12 Elm', value: '$12,400.00', stage: 'Proposal', id: '41' };
  assert.equal(cw.fillDeal('{{deal.title}} / {{deal.value}} / {{ deal.stage }} / #{{deal.id}}', d), 'Reroof 12 Elm / $12,400.00 / Proposal / #41');
  assert.equal(cw.fillDeal('{{deal.title}}', null), '');
  assert.equal(cw.fillDeal('{{deal.stage | default: "not set"}}', { stage: '' }), 'not set');
  assert.equal(cw.fillDeal("{{deal.stage | default: 'x'}}", null), 'x');
  assert.equal(cw.fillDeal('{{deal.title}}', { title: '{{custom.secret}} and {{deal.value}}' }), '{ {custom.secret} } and { {deal.value} }', 'a deal named like a token prints as text; the merge pass after this one cannot evaluate it');
  assert.equal(cw.fillDeal('{{deal.nope}} {{contact.name}}', d), '{{deal.nope}} {{contact.name}}', 'only the four deal keys; other markers pass through to the merge pass');
});

// ---------- the signing link ----------
test('the public paths are exactly 32 lowercase hex characters; nothing else opens', () => {
  const t = 'a'.repeat(32);
  for (const p of [`/ct/${t}`, `/ct/${t}/contract.pdf`, `/ct/${t}/certificate.pdf`, `/ct/${t}/file/12`]) assert.equal(isPublicPath(p), true, p);
  for (const p of [`/ct/${'a'.repeat(31)}`, `/ct/${'A'.repeat(32)}`, `/ct/${t}/x`, `/ct/${t}/file/abc`, `/ct/${t}/file/`, '/ct/', '/ct', `/ct/${t}/../crm/contracts`]) assert.equal(isPublicPath(p), false, p);
  assert.equal(isPublicPath('/crm/contract-files/5'), false, 'staff downloads need a login');
  assert.equal(isPublicPath('/crm/contract-files'), false);
  assert.match(t, cw.TOKEN); assert.doesNotMatch('g'.repeat(32), cw.TOKEN);
});
test('only the known channels send', () => { assert.deepEqual(cw.CHANNELS, ['email', 'sms', 'link']); assert.equal(cw.MAX_EXPIRY_DAYS, 90); });

// ---------- GHL-197: the workflow step ----------
test('the Send documents and contracts step asks for a template, a title and a channel', () => {
  const f = wf.PAY_STEP_FIELDS.send_documents_and_contracts;
  assert.deepEqual(f.map(([k]) => k), ['template_id', 'title', 'channel']);
});
