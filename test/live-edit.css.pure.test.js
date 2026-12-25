// Live Edit (Dec 25, 2026) — CSS sanitizer, pure tests. The sanitizer is the
// security boundary of the whole feature: owner-supplied CSS is stored and
// then served to EVERY visitor inside a <style> element, so anything that
// could break out of the style context or smuggle script must be refused,
// loudly, at save time — never silently mangled.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { sanitizeSelector, sanitizeDeclarations, composeRule } = await import('../src/live-edit/css.js');
const invalidCss = (e) => e && e.code === 'invalid_css';

test('live-edit css: plain declarations pass through normalized', () => {
  assert.equal(sanitizeDeclarations('width: 72px; height: auto;'), 'width:72px;height:auto');
  assert.equal(sanitizeDeclarations('max-width:72px;height:auto;border-radius:12px'), 'max-width:72px;height:auto;border-radius:12px');
  assert.equal(sanitizeDeclarations('color: #036859; background-color: rgb(3, 104, 89)'), 'color:#036859;background-color:rgb(3, 104, 89)');
  assert.equal(sanitizeDeclarations('margin: 0 auto; font-size: 1.25rem; opacity: .9'), 'margin:0 auto;font-size:1.25rem;opacity:.9');
});

test('live-edit css: script vectors and style-breakout are refused', () => {
  const bad = [
    'width: expression(alert(1))',
    'background: url(javascript:alert(1))',
    'background-image: url(https://evil.example/x.png)',
    'width: 10px; } </style><script>alert(1)</script>',
    'behavior: url(x.htc)',
    '-moz-binding: url(http://evil.example/x.xml#x)',
    'width: 10px; @import "https://evil.example/x.css"',
    'content: "</style>"',
    'width: \\65 xpression(alert(1))',
    'background: url(data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    'width: 10px; /* comment */ color: red',
  ];
  for (const css of bad) assert.throws(() => sanitizeDeclarations(css), invalidCss, css);
});

test('live-edit css: unknown properties and malformed declarations are refused', () => {
  assert.throws(() => sanitizeDeclarations('made-up-prop: 1px'), invalidCss);
  assert.throws(() => sanitizeDeclarations('--brand: red'), invalidCss);
  assert.throws(() => sanitizeDeclarations('width'), invalidCss);
  assert.throws(() => sanitizeDeclarations('width:'), invalidCss);
  assert.throws(() => sanitizeDeclarations(''), invalidCss);
  assert.throws(() => sanitizeDeclarations(null), invalidCss);
  assert.throws(() => sanitizeDeclarations('width: ' + '9'.repeat(400)), invalidCss);
});

test('live-edit css: selectors are validated', () => {
  assert.equal(sanitizeSelector('.brand-kit img'), '.brand-kit img');
  assert.equal(sanitizeSelector('#hero > .title, .card .price'), '#hero > .title, .card .price');
  assert.equal(sanitizeSelector('div.card:nth-of-type(2)'), 'div.card:nth-of-type(2)');
  assert.throws(() => sanitizeSelector('</style><script>alert(1)</script>'), invalidCss);
  assert.throws(() => sanitizeSelector('a { color: red }'), invalidCss);
  assert.throws(() => sanitizeSelector('@import "x"'), invalidCss);
  assert.throws(() => sanitizeSelector(''), invalidCss);
  assert.throws(() => sanitizeSelector('div; color: red'), invalidCss);
});

test('live-edit css: composeRule wraps sanitized parts only', () => {
  assert.equal(composeRule('.brand-kit img', 'max-width:72px;height:auto'), '.brand-kit img{max-width:72px;height:auto}');
  assert.throws(() => composeRule('.x', 'width: expression(1)'), invalidCss);
});
