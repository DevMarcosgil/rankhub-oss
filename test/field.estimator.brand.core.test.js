// test/field.estimator.brand.core.test.js - R5b: the pure color rules of the estimator page (no database).
import { test } from 'node:test';
import assert from 'node:assert/strict';
const B = await import('../src/field/estimator-brand.js');

test('color: hex is normalized, white or black text is picked by contrast, and a color neither can carry is refused', () => {
  assert.equal(B.normHex('#ABC'), '#aabbcc');
  assert.equal(B.normHex(' #0F6B5C '), '#0f6b5c');
  for (const bad of ['0f6b5c', '#12', '#12345', '#1234567', '#gggggg', 'red', 'rgb(1,2,3)', 'url(x)', '#fff;x:y']) assert.equal(B.normHex(bad), null, bad);
  assert.equal(B.readableOn('#0f6b5c').text, '#ffffff');
  assert.equal(B.readableOn('#ffd54a').text, '#111111');
  assert.ok(B.contrast('#000000', '#ffffff') > 20.9 && B.contrast('#000000', '#ffffff') < 21.1);
  assert.equal(B.readableOn('#7a7a7a'), null, 'a mid gray reads under 4.5:1 with both white and near-black');
  assert.throws(() => B.checkBrandColor('#7a7a7a'), /hard to read/);
  assert.throws(() => B.checkBrandColor('blue'), /hex color/);
  assert.equal(B.checkBrandColor(''), null);
  assert.equal(B.checkBrandColor('#0f6b5c'), '#0f6b5c');
});

