import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFormatPacket, FORMAT_PACKET_LIMITS } from '../src/content/aiseo-format-packet.js';

const input = {
  title: 'Example roof-care checklist',
  sourceText: 'The example checklist includes a section for roof photos.\nUna cita exacta: «revisar primero».',
  canonicalUrl: 'https://example.com/roof-care',
  readerAction: 'Read the original checklist',
};
const formats = ['Website page', 'Long-form video', 'Short video clip', 'Google Business Profile post', 'Social caption'];

test('one source produces exactly five distinguishable draft outlines, preserving source wording', () => {
  const packet = buildFormatPacket(input);
  assert.equal(packet.status, 'ready');
  assert.deepEqual(packet.errors, []);
  assert.deepEqual(packet.sections.map(s => s.name), formats);
  const steps = [];
  for (const { text } of packet.sections) {
    assert.ok(text.endsWith(input.sourceText));
    assert.ok(text.includes(input.title));
    assert.ok(text.includes(input.canonicalUrl));
    assert.ok(text.includes(input.readerAction));
    assert.ok(text.includes('not checked'));
    assert.ok(text.includes('not ready to publish'));
    steps.push(text.split('\n').find(line => line.startsWith('Next step:')));
  }
  assert.ok(steps.every(Boolean));
  assert.equal(new Set(steps).size, 5);
  assert.deepEqual(buildFormatPacket(input), packet);
});

test('missing optional facts use labeled placeholders, not invented details', () => {
  const packet = buildFormatPacket({ title: 'Example', sourceText: 'Original source only.' });
  assert.equal(packet.status, 'ready');
  for (const { text } of packet.sections) {
    assert.ok(text.includes('Source URL: [add a verified'));
    assert.ok(text.includes('Reader action: [add a verified'));
    assert.doesNotMatch(text, /https?:|\$\d/);
    assert.ok(text.endsWith('Original source only.'));
  }
  const sourceText = '  indented verbatim\nnext line\n';
  assert.ok(buildFormatPacket({ title: 'Example', sourceText }).sections.every(s => s.text.endsWith(sourceText)));
});

test('bad and oversize inputs return structured errors without echoing supplied values', () => {
  for (const value of [null, [], 42]) assert.equal(buildFormatPacket(value).errors[0].field, 'input');
  const result = buildFormatPacket({ title: '  ', sourceText: ['not text'], readerAction: 'x'.repeat(261) });
  assert.deepEqual(result.errors.map(e => e.field), ['title', 'sourceText', 'readerAction']);
  assert.deepEqual(result.sections, []);
  assert.equal(result.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(result), /not text|xxx/);
  const oversize = buildFormatPacket({ ...input, sourceText: 'a'.repeat(FORMAT_PACKET_LIMITS.sourceText + 1) });
  assert.equal(oversize.errors[0].field, 'sourceText');
  assert.equal(buildFormatPacket({ ...input, title: 'bad\u202etitle' }).status, 'invalid');
  assert.equal(buildFormatPacket({ ...input, readerAction: 'bad\nline' }).status, 'invalid');
});

test('source excerpt is bounded and does not split an emoji', () => {
  const prefix = 'x'.repeat(FORMAT_PACKET_LIMITS.excerpt - 1);
  const packet = buildFormatPacket({ title: 'Multilingual source', sourceText: prefix + '🏠' + ' tail' });
  assert.equal(packet.status, 'ready');
  for (const { text } of packet.sections) {
    assert.ok(text.includes('truncated; review the full original'));
    assert.equal(text.split('\n').at(-1), prefix);
    assert.doesNotMatch(text.split('\n').at(-1), /tail|[\uD800-\uDFFF]/u);
  }
});

test('source reference accepts ordinary HTTP(S) domains only and performs no fetch', () => {
  assert.equal(buildFormatPacket({ ...input, canonicalUrl: 'http://sub.example.com/post?q=1' }).status, 'ready');
  for (const canonicalUrl of [
    'javascript:alert(1)', 'https:////example.com', '//example.com/', 'https://localhost/a',
    'http://127.1/', 'http://169.254.169.254/', 'http://2130706433/', 'https://[::1]/',
    'https://asset.internal/file', 'https://foo.test/', 'https://user:pass@example.com/', 'https://@example.com/',
    'https://example.com:443/', 'https://example.com:8443/', 'https://example.com\\@evil.com/',
    'https://intra net.org/', 'https://intranet/', 'ftp://example.com/',
  ]) {
    const result = buildFormatPacket({ ...input, canonicalUrl });
    assert.deepEqual(result.errors.map(e => e.field), ['canonicalUrl'], canonicalUrl);
    assert.deepEqual(result.sections, []);
  }
});
