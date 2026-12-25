// test/field.rich-text.pure.test.js — Roofr L3 (RX-w3-24 safe rich text), no database.
// The rich text of a proposal text section is a small Markdown subset parsed into a tree and rebuilt as page HTML from an allow-list:
// bold, italic, underline, lists, https links, simple tables, three sizes, five colours. Hostile input must stay text. Also the rich
// flag of a text section. Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const R = await import('../src/field/rich-text.js');
const S = await import('../src/field/proposal-sections.js');

const html = (s) => R.richToHtml(s);
// Every tag the output may hold, and nothing else.
const TAGS = new Set(['div', 'p', 'br', 'strong', 'em', 'u', 'span', 'a', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'h2', 'h3', 'h4', 'blockquote']);
const tagsIn = (out) => [...out.matchAll(/<\/?([a-z0-9]+)/gi)].map(m => m[1].toLowerCase());
const attrsIn = (out) => [...out.matchAll(/<[a-z0-9]+\s+([^>]*)>/gi)].flatMap(m => [...m[1].replace(/"[^"]*"/g, '""').matchAll(/([a-z-]+)=/gi)].map(x => x[1].toLowerCase()));

test('RX-w3-24 markup: bold, italic, underline, lists, link, table, size and colour become the matching tags', () => {
  const out = html('**bold** and *italic* and __under__\n\n- one\n- two\n\n1. first\n2. second\n\n[Pay here](https://example.com/pay?a=1&b=2)\n\n{large}big{/large} {color:red}warn{/color}\n\n| Item | Cost |\n| --- | --- |\n| Shingles | 10 |');
  assert.match(out, /<strong>bold<\/strong> and <em>italic<\/em> and <u>under<\/u>/);
  assert.match(out, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(out, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(out, /<a href="https:\/\/example\.com\/pay\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">Pay here<\/a>/);
  assert.match(out, /<span class="rt-s-large">big<\/span> <span class="rt-c-red">warn<\/span>/);
  assert.match(out, /<table class="rt-table"><thead><tr><th>Item<\/th><th>Cost<\/th><\/tr><\/thead><tbody><tr><td>Shingles<\/td><td>10<\/td><\/tr><\/tbody><\/table>/);
  assert.ok(out.startsWith('<div class="rt">') && out.endsWith('</div>'));
});

test('RX-w3-24 plain text stays plain: no markers, no change except the paragraph wrapper; line breaks are kept', () => {
  assert.equal(html('Workmanship is guaranteed.\nCall us with questions.'), '<div class="rt"><p>Workmanship is guaranteed.<br>Call us with questions.</p></div>');
  assert.equal(html('2 * 3 * 4 = 24'), '<div class="rt"><p>2 * 3 * 4 = 24</p></div>', 'a star with spaces around it is not italic');
  assert.equal(html(''), '<div class="rt"></div>');
});

test('RX-w3-24 hostile input: script, event handlers, javascript: and data: links never reach the page as markup', () => {
  const hostile = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '[click](javascript:alert(1))',
    '[click](JaVaScRiPt:alert(1))',
    '[click](data:text/html;base64,PHNjcmlwdD4=)',
    '[click](http://insecure.example.com)',
    '[click](//evil.example.com)',
    '[click](https://user:pw@evil.example.com/)',
    '[click](https://x.example.com/"onmouseover="alert(1))',
    '**<b onclick=alert(1)>x</b>**',
    '{color:red}<svg onload=alert(1)>{/color}',
    '| <script> | <iframe src=javascript:alert(1)> |\n| --- | --- |\n| <style>*{display:none}</style> | x |',
  ];
  for (const h of hostile) {
    const out = html(h);
    for (const t of tagsIn(out)) assert.ok(TAGS.has(t), `tag <${t}> is not allowed (input ${h})`);
    for (const a of attrsIn(out)) assert.ok(['class', 'href', 'target', 'rel'].includes(a), `attribute ${a} is not allowed (input ${h})`);
    assert.ok(!/<script|<img|<svg|<iframe|<style|<b\b/i.test(out), `raw tag survived: ${h}`);
    assert.ok(!/href="(?!https:\/\/)/i.test(out), `a link that is not https survived: ${h}`);
    assert.ok(!/style=/i.test(out));
  }
  assert.match(html('<script>alert(1)</script>'), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, 'shown as text');
  assert.match(html('[click](javascript:alert(1))'), /click/, 'the label of a refused link stays');
  assert.ok(!html('[click](javascript:alert(1))').includes('<a '));
  assert.ok(!html('[click](http://insecure.example.com)').includes('<a '), 'https only');
});

test('RX-w3-24 nested and unclosed markers: nothing throws, nothing is left half open', () => {
  assert.equal(html('**bold *both* bold**'), '<div class="rt"><p><strong>bold <em>both</em> bold</strong></p></div>');
  assert.equal(html('**never closed'), '<div class="rt"><p>**never closed</p></div>');
  assert.equal(html('*never closed'), '<div class="rt"><p>*never closed</p></div>');
  assert.equal(html('{large}never closed'), '<div class="rt"><p>{large}never closed</p></div>');
  assert.equal(html('{color:purple}x{/color}'), '<div class="rt"><p>{color:purple}x{/color}</p></div>', 'a colour outside the palette is text');
  assert.equal(html('[label](https://example.com'), '<div class="rt"><p>[label](https://example.com</p></div>');
  const deep = '**' .repeat(40) + 'x' + '**'.repeat(40);
  const out = html(deep);
  assert.equal((out.match(/<strong>/g) || []).length, (out.match(/<\/strong>/g) || []).length, 'every opened tag is closed');
  const unbalanced = html('<b>**x</i></table></div></p></a>');
  assert.equal((unbalanced.match(/<div/g) || []).length, 1, 'stray closing tags cannot add or close layout');
  html('x'.repeat(8000)); html('{large}'.repeat(2000)); html('['.repeat(4000)); html('*'.repeat(4000)); html('|'.repeat(3000));
});

test('RX-w3-24 backslash keeps a marker as typed', () => {
  assert.equal(html('2 \\* 3 \\* 4 and \\*\\*not bold\\*\\*'), '<div class="rt"><p>2 * 3 * 4 and **not bold**</p></div>');
  assert.equal(R.mdEscape('a*b_c[d](e){f}|g\\'), 'a\\*b\\_c\\[d\\]\\(e\\)\\{f\\}\\|g\\\\');
});

test('RX-w3-24 tables: first row is the header only with the dashes line; width follows the widest row; capped', () => {
  assert.match(html('| a | b |\n| 1 | 2 |'), /<tbody><tr><td>a<\/td><td>b<\/td><\/tr><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody>/, 'no dashes line: no header');
  assert.match(html('| a | b | c |\n| --- | --- | --- |\n| 1 |'), /<tr><td>1<\/td><td><\/td><td><\/td><\/tr>/, 'a short row is padded');
  const wide = html('| ' + Array.from({ length: 20 }, (_, i) => 'c' + i).join(' | ') + ' |');
  assert.equal((wide.match(/<td>/g) || []).length, 8, 'at most 8 columns');
  const tall = html(Array.from({ length: 200 }, () => '| x |').join('\n'));
  assert.ok((tall.match(/<tr>/g) || []).length <= 60, 'at most 60 rows');
  assert.match(html('| a \\| b | c |'), /<td>a \| b<\/td>/, 'an escaped pipe stays in its cell');
});

test('RX-w3-24 safeHttpsUrl: https only, no credentials, no quotes or spaces', () => {
  assert.equal(R.safeHttpsUrl('https://example.com/a b'), null);
  assert.equal(R.safeHttpsUrl('https://example.com/ok'), 'https://example.com/ok');
  for (const bad of ['http://example.com', 'javascript:alert(1)', 'data:text/plain,hi', 'ftp://example.com', '//example.com', 'https://u:p@example.com', 'https://', 'https://example.com/"x', "https://example.com/'x", '', null, undefined, 'https://' + 'a'.repeat(600) + '.com']) {
    assert.equal(R.safeHttpsUrl(bad), null, String(bad).slice(0, 40));
  }
});

test('RX-w3-24 withRichHtml: only a rich text section gets page HTML; plain sections are untouched', () => {
  const list = [
    { id: 'cover', type: 'cover', name: 'Cover', visible: true },
    { id: 't1', type: 'text', name: 'Plain', visible: true, content: '**not bold here**' },
    { id: 't2', type: 'text', name: 'Rich', visible: true, content: '**bold**', format: 'rich' },
  ];
  const out = R.withRichHtml(list);
  assert.equal(out[1], list[1], 'a plain section is the same object');
  assert.equal(out[1].html, undefined);
  assert.equal(out[2].html, '<div class="rt"><p><strong>bold</strong></p></div>');
  assert.equal(list[2].html, undefined, 'the stored list is not changed');
  assert.equal(R.withRichHtml(null), null);
});

test('RX-w3-24 a signer name typed into a pill is never read as markup in a rich section', () => {
  const list = [{ id: 't1', type: 'text', name: 'Accept', visible: true, format: 'rich', content: 'Sign: {{customer_signature}}' }];
  const evil = '**x** [pay](https://evil.example.com) {large}';
  const out = S.withPills(list, { customer: { name: evil, signed_at: 'now' }, fmt: v => v });
  const page = R.richToHtml(out[0].content);
  assert.ok(!page.includes('<a '), 'no link made from a typed name');
  assert.ok(!page.includes('<strong>') && !page.includes('rt-s-large'));
  assert.ok(page.includes('**x** [pay](https://evil.example.com) {large}, now'), 'the name reads as typed');
  const blank = R.richToHtml(S.withPills(list, {})[0].content);
  assert.ok(blank.includes('Customer signature: ______________') && !blank.includes('<u>'), 'the blank signature line is not an underline marker');
  const plain = S.withPills([{ ...list[0], format: undefined }], { customer: { name: 'Pat Example', signed_at: 'x' }, fmt: v => v });
  assert.equal(plain[0].content, 'Sign: Customer signature: Pat Example, x', 'a plain section is filled as before');
});

test('RX-w3-24 sections: the rich flag is kept on a text section, dropped on others, and plain sections have no flag', () => {
  const list = S.resolveSections([
    { id: 't1', type: 'text', name: 'A', visible: true, content: 'x', format: 'rich' },
    { id: 't2', type: 'text', name: 'B', visible: true, content: 'y' },
    { id: 't3', type: 'text', name: 'C', visible: true, content: 'z', format: '<script>' },
    { id: 'intro', type: 'intro', name: 'Intro', visible: true, format: 'rich' },
  ]);
  assert.equal(list.find(s => s.id === 't1').format, 'rich');
  assert.equal(list.find(s => s.id === 't2').format, undefined);
  assert.equal(list.find(s => s.id === 't3').format, undefined, 'only "rich" is a format');
  assert.equal(list.find(s => s.id === 'intro').format, undefined);
  const added = S.applyOp(S.defaultSections(), { op: 'add', type: 'text', name: 'Notes', content: '**hi**', text_format: 'rich' });
  assert.equal(added.at(-1).format, 'rich');
  const renamed = S.applyOp(added, { op: 'rename', section_id: added.at(-1).id, name: 'Notes', content: 'plain now', text_format: 'plain' });
  assert.equal(renamed.at(-1).format, undefined);
  const kept = S.applyOp(added, { op: 'rename', section_id: added.at(-1).id, name: 'Renamed' });
  assert.equal(kept.at(-1).format, 'rich', 'a rename that does not send the format keeps it');
  assert.equal(S.planOf(added).after.at(-1).format, 'rich', 'the page and the PDF read the flag from the plan');
});

test('Docs editor blocks: # / ## / ### lines become headings, > lines a quote, fences drop their markers', () => {
  const blocks = R.parseRich('# Big title\n\nIntro line\n## Section head\n> quoted words\n> second quoted line\n```\ncode-ish line\n```\n### Small head');
  assert.deepEqual(blocks.map((b) => b.t), ['h', 'p', 'h', 'q', 'p', 'h']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[2].level, 2);
  assert.equal(blocks[5].level, 3);
  const out = html('# Big title\n\n> quoted words');
  assert.match(out, /<h2 class="rt-h rt-h1">Big title<\/h2>/);
  assert.match(out, /<blockquote class="rt-q">quoted words<\/blockquote>/);
  assert.ok(!out.includes('```'), 'fence markers never reach the page');
  // A heading line ends a paragraph instead of joining it, and # mid-line is plain text.
  assert.deepEqual(R.parseRich('text\n# Head').map((b) => b.t), ['p', 'h']);
  assert.deepEqual(R.parseRich('a # not a heading').map((b) => b.t), ['p']);
});
