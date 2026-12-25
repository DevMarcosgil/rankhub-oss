// test/crm.doc-templates.pure.test.js - Roofr L5 RX-w5-33: the default Proposal, Change order and PDF Signer email templates, pure (no database).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOC_TEMPLATES, DOC_KEYS, cleanDocTemplate, renderDocTemplate, safeButtonHref } from '../src/crm/doc-templates.js';
import { composeDocEmail } from '../src/crm/doc-email.js';

const LINK = 'https://app.example.com/p/0123456789abcdef0123456789abcdef';
const V = { customer_name: 'Dana', business: 'Acme Roofing', number: 'P-0007', proposal_number: 'P-0007', document_name: 'Work authorization' };

test('three templates, each with a fixed button label', () => {
  assert.deepEqual(DOC_KEYS, ['doc_proposal', 'doc_change_order', 'doc_pdf_signer']);
  assert.deepEqual(DOC_KEYS.map(k => DOC_TEMPLATES[k].button), ['View Proposal', 'View Change Order', 'View and Sign']);
});

test('built-in wording: subject, text and HTML with the button for every template; the button address is the link given', () => {
  for (const key of DOC_KEYS) {
    const r = renderDocTemplate(key, null, V, LINK);
    assert.ok(r.subject.length > 5 && !r.subject.includes('{{'), key);
    assert.match(r.text, /^Hello Dana,/);
    assert.ok(r.text.includes(`${DOC_TEMPLATES[key].button}:\n${LINK}`), `${key}: the text carries the label and the link`);
    assert.ok(!r.text.includes('{{'));
    assert.ok(r.html.includes(`<a href="${LINK}"`) && r.html.includes('data-cta'), `${key}: the HTML has the button`);
    assert.ok(r.html.includes(`>${DOC_TEMPLATES[key].button}</a>`));
    assert.equal(r.html.split('<a ').length - 1, 1, 'one link only');
  }
  assert.equal(renderDocTemplate('doc_proposal', null, V, LINK).subject, 'Proposal P-0007 from Acme Roofing');
  assert.equal(renderDocTemplate('doc_change_order', null, V, LINK).subject, 'Change order P-0007 on proposal P-0007 from Acme Roofing');
  assert.equal(renderDocTemplate('doc_pdf_signer', null, V, LINK).subject, 'Work authorization is ready to sign - Acme Roofing');
});

test('compared with today (composeDocEmail send_proposal): the subject is identical, with and without a business; the text differs by the button line', () => {
  for (const business of ['Acme Roofing', '']) {
    const today = composeDocEmail({ kind: 'send_proposal', doc: { id: 1, number: 'P-0007' }, contact: { name: 'Dana Lee' }, business, link: LINK });
    const now = renderDocTemplate('doc_proposal', null, { customer_name: 'Dana', business, number: 'P-0007' }, LINK);
    assert.equal(now.subject, today.subject);
    assert.match(now.text, /^Hello Dana,\n\nYour proposal P-0007 is ready\./);
    assert.ok(now.text.endsWith(`Thank you,\n${business || 'Our team'}`));
    assert.ok(now.text.includes(`View Proposal:\n${LINK}`));
  }
});

test('customer values are escaped in the HTML: markup in a name cannot add an element, and the text stays literal', () => {
  const evil = { ...V, customer_name: '<img src=x onerror=alert(1)>', business: 'A & B "Roofing" <b>', number: '<script>x</script>' };
  for (const key of DOC_KEYS) {
    const r = renderDocTemplate(key, null, evil, LINK);
    assert.ok(!/<img|<script|<b>/.test(r.html), `${key}: no injected tag`);
    assert.ok(r.html.includes('&lt;img src=x onerror=alert(1)&gt;'), key);
    assert.ok(r.html.includes('A &amp; B &quot;Roofing&quot; &lt;b&gt;'), key);
  }
  assert.ok(renderDocTemplate('doc_proposal', null, evil, LINK).text.includes('<img src=x onerror=alert(1)>'), 'plain text keeps the characters');
});

test('the button address is only an https address or one on this site; anything else leaves the text link and no HTML', () => {
  assert.equal(safeButtonHref('https://a.example/p/x'), 'https://a.example/p/x');
  assert.equal(safeButtonHref('/p/abc'), '/p/abc');
  for (const bad of ['javascript:alert(1)', 'http://a.example/p', '//evil.example/x', 'https://a.example/"onmouseover="x', "https://a.example/'x", 'https://a.example/<x>', '', null, 'data:text/html,x']) assert.equal(safeButtonHref(bad), '', String(bad));
  assert.equal(renderDocTemplate('doc_proposal', null, V, 'javascript:alert(1)').html, '');
  assert.equal(renderDocTemplate('doc_proposal', null, V, 'https://a.example/p/x" onclick="y').html, '', 'a quote in the address is refused, never put in an attribute');
});

test('a reworded template is used and the button sits where {{button}} is', () => {
  const saved = { subject: 'Your roof proposal {{number}}', body: 'Hi {{customer_name}},\n\n{{button}}\n\nCall us any time.\n{{business}}' };
  const r = renderDocTemplate('doc_proposal', saved, V, LINK);
  assert.equal(r.subject, 'Your roof proposal P-0007');
  assert.ok(r.text.startsWith(`Hi Dana,\n\nView Proposal:\n${LINK}\n\nCall us any time.`));
  assert.ok(r.html.indexOf('Hi Dana') < r.html.indexOf('data-cta') && r.html.indexOf('data-cta') < r.html.indexOf('Call us any time.'));
});

test('cleanDocTemplate: unknown key 404; plain text only; known fields only; {{button}} once; no web addresses; sizes', () => {
  const ok = { subject: 'Proposal {{number}}', body: 'Hello {{customer_name}}, open it: {{button}} Thanks.' };
  assert.deepEqual(cleanDocTemplate('doc_proposal', ok), ok);
  const fails = (key, input, status, re) => assert.throws(() => cleanDocTemplate(key, input), e => e.statusCode === status && re.test(e.message));
  fails('password_reset', ok, 404, /cannot be edited/);
  fails('doc_proposal', { ...ok, subject: '' }, 400, /subject/);
  fails('doc_proposal', { ...ok, subject: 'x'.repeat(201) }, 400, /200/);
  fails('doc_proposal', { ...ok, body: 'short' }, 400, /10 to 2000/);
  fails('doc_proposal', { ...ok, body: 'x'.repeat(2001) }, 400, /10 to 2000/);
  fails('doc_proposal', { ...ok, body: 'Hello <b>{{customer_name}}</b> {{button}}' }, 400, /HTML/);
  fails('doc_proposal', { ...ok, subject: '<i>x</i> {{number}}' }, 400, /HTML/);
  fails('doc_proposal', { ...ok, body: 'Hello {{proposal_number}} {{button}} please' }, 400, /not available/);
  fails('doc_proposal', { ...ok, body: 'Hello {{customer_name}} no button at all' }, 400, /\{\{button\}\}/);
  fails('doc_proposal', { ...ok, body: 'Hello {{button}} again {{button}} twice' }, 400, /\{\{button\}\}/);
  fails('doc_proposal', { ...ok, subject: 'See {{button}}' }, 400, /subject/);
  fails('doc_proposal', { ...ok, body: 'Open https://evil.example/x {{button}} now' }, 400, /web address/);
  fails('doc_proposal', { ...ok, body: 'Visit evil.com {{button}} now ok' }, 400, /web address/);
  fails('doc_proposal', { ...ok, subject: 'Pay at evil.com {{number}}' }, 400, /web address/);
  const co = { subject: 'CO {{proposal_number}}', body: 'Hello {{customer_name}} {{button}}' };
  assert.deepEqual(cleanDocTemplate('doc_change_order', co), co);
});

test('every built-in template passes its own validation', () => {
  for (const key of DOC_KEYS) assert.doesNotThrow(() => cleanDocTemplate(key, DOC_TEMPLATES[key]), key);
});
