// test/field.estimator.core.test.js — the Instant Estimator's pure rules (migration 258): price math in integer cents, the three
// gate conditions that lock a price, the slope bands, dollar parsing and the token hash. No database. Fixtures use made-up
// prices only to test arithmetic: no price exists anywhere in the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hashToken, tokenHint, newUrlToken } from '../src/util/token-hash.js';
import { decide, priceRange, centsOfDollars, bandOfPitch, bandOfTotals, normAddress, parseQuestions, squaresOf, GATE_REQUIRED, MATERIALS, BANDS } from '../src/field/estimator-core.js';

const PRICE = { low_cents_per_sq: 45000, high_cents_per_sq: 55000 };
const AREA = { area_sqft: 2000 };

test('price math: area / 100 squares times the typed cents per square, rounded to a whole cent', () => {
  assert.deepEqual(priceRange({ areaSqft: 2000, lowCentsPerSq: 45000, highCentsPerSq: 55000 }), { squares: 20, low_cents: 900000, high_cents: 1100000 });
  const odd = priceRange({ areaSqft: 1341.64, lowCentsPerSq: 45050, highCentsPerSq: 55025 });
  assert.equal(odd.low_cents, Math.round(13.4164 * 45050));
  assert.equal(odd.high_cents, Math.round(13.4164 * 55025));
  assert.ok(Number.isInteger(odd.low_cents) && Number.isInteger(odd.high_cents));
  assert.equal(squaresOf(1850), 18.5);
});

test('price math refuses what is not whole cents above zero, a high below the low, or no area (fixtures that must fail)', () => {
  assert.throws(() => priceRange({ areaSqft: 2000, lowCentsPerSq: 450.5, highCentsPerSq: 55000 }), /whole cents/);
  assert.throws(() => priceRange({ areaSqft: 2000, lowCentsPerSq: 0, highCentsPerSq: 55000 }), /whole cents/);
  assert.throws(() => priceRange({ areaSqft: 2000, lowCentsPerSq: 55000, highCentsPerSq: 45000 }), /high price/);
  assert.throws(() => priceRange({ areaSqft: 0, lowCentsPerSq: 45000, highCentsPerSq: 55000 }), /roof area/);
  assert.throws(() => priceRange({ areaSqft: NaN, lowCentsPerSq: 45000, highCentsPerSq: 55000 }), /roof area/);
});

test('all three conditions hold: the range shows', () => {
  const d = decide({ gate: true, price: PRICE, area: AREA, material: 'tpo', band: 'low' });
  assert.equal(d.show, true);
  assert.deepEqual(d.range, { squares: 20, low_cents: 900000, high_cents: 1100000 });
});

test('each condition alone locks the price (fixtures that must fail): gate, price, area, and an unchosen roof type or slope', () => {
  assert.deepEqual(decide({ gate: false, price: PRICE, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'gate' });
  assert.deepEqual(decide({ gate: true, price: null, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'no_price' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: null, material: 'tpo', band: 'low' }), { show: false, reason: 'no_area' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: { area_sqft: 0 }, material: 'tpo', band: 'low' }), { show: false, reason: 'no_area' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: AREA, material: '', band: 'low' }), { show: false, reason: 'no_choice' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: AREA, material: 'slate', band: 'low' }), { show: false, reason: 'no_choice' });
  assert.deepEqual(decide({ gate: true, price: PRICE, area: AREA, material: 'tpo', band: '' }), { show: false, reason: 'no_choice' });
  // A stored price that is zero or not a whole number never becomes a number on the page.
  assert.deepEqual(decide({ gate: true, price: { low_cents_per_sq: 0, high_cents_per_sq: 55000 }, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'no_price' });
  assert.deepEqual(decide({ gate: true, price: { low_cents_per_sq: 45000.5, high_cents_per_sq: 55000 }, area: AREA, material: 'tpo', band: 'low' }), { show: false, reason: 'no_price' });
});

test('the gate order: with the gate off nothing else can unlock a price', () => {
  assert.equal(decide({ gate: false, price: PRICE, area: AREA, material: 'pvc', band: 'steep' }).show, false);
  assert.equal(GATE_REQUIRED, 4, 'the estimator gate is the same four verified roofs runGate() needs');
});

test('slope bands from a pitch and from a measure: the band holding the most roof area wins', () => {
  assert.deepEqual([0, 4, 5, 8, 9, 14].map(bandOfPitch), ['low', 'low', 'medium', 'medium', 'steep', 'steep']);
  assert.equal(bandOfPitch(-1), null);
  assert.equal(bandOfTotals({ by_pitch: [{ pitch: 3, area_sqft: 300 }, { pitch: 6, area_sqft: 900 }, { pitch: 7, area_sqft: 200 }] }), 'medium');
  assert.equal(bandOfTotals({ by_pitch: [] }), null);
  assert.equal(bandOfTotals(null), null);
});

test('dollars to cents without floating point; anything odd is refused', () => {
  assert.equal(centsOfDollars('450'), 45000);
  assert.equal(centsOfDollars('450.5'), 45050);
  assert.equal(centsOfDollars('$1,250.07'), 125007);
  assert.equal(centsOfDollars('0.29'), 29);
  for (const bad of ['', 'abc', '-5', '4.505', '1e3', '12 00', null, undefined]) assert.equal(centsOfDollars(bad), null, String(bad));
});

test('address and question helpers', () => {
  assert.equal(normAddress(' 1427  Maple Lane,  Richmond KY.'), '1427 maple lane richmond ky');
  assert.deepEqual(parseQuestions('One?\n\n  Two?  \r\nThree?\nFour?\nFive?\nSix?'), ['One?', 'Two?', 'Three?', 'Four?', 'Five?']);
  assert.deepEqual(Object.keys(MATERIALS), ['shingle', 'metal', 'tpo', 'pvc']);
  assert.deepEqual(Object.keys(BANDS), ['low', 'medium', 'steep']);
});

test('token hashing: SHA-256 hex, the same value migration 253 computes, never the token itself', () => {
  const t = newUrlToken();
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  const h = hashToken(t);
  assert.match(h, /^[a-f0-9]{64}$/);
  assert.notEqual(h, t);
  assert.equal(hashToken(t), h);
  assert.notEqual(hashToken(`${t}x`), h);
  assert.equal(hashToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'the standard SHA-256 test vector');
  assert.equal(tokenHint(t), t.slice(-6));
});

test('no default price lives in the code or the migration: no dollar or cents literal that could be shown', () => {
  const files = ['src/field/estimator-core.js', 'src/field/estimator.js', 'src/routes/estimator.js', 'src/tools/field-estimator.js', 'views/public/estimate.ejs', 'views/tools/field-estimator.ejs', 'migrations/258_roofr_instant_estimator.sql'];
  for (const f of files) {
    const text = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\$\s?\d/, `${f} holds a dollar amount`);
    assert.doesNotMatch(text, /INSERT\s+INTO\s+field_estimator_prices\s*\(.*\)\s*VALUES\s*\(\s*\d/is, `${f} seeds a price`);
  }
  const mig = fs.readFileSync(new URL('../migrations/258_roofr_instant_estimator.sql', import.meta.url), 'utf8');
  assert.doesNotMatch(mig, /INSERT/i, 'the migration inserts nothing');
});

// ---------- QR code (PNG and SVG) and the embed snippets ----------
import zlib from 'node:zlib';
import { qrMatrix, qrSvg } from '../src/field/qr.js';
import { qrPng, crc32 } from '../src/field/qr-png.js';
import { iframeSnippet, scriptSnippet, loaderJs, EMBED_CSP, PAGE_CSP, SANDBOX, TOKEN_RE } from '../src/field/estimator-embed.js';

function decodePng(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  let off = 8; const chunks = {};
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8); const data = buf.subarray(off + 8, off + 8 + len);
    assert.equal(buf.readUInt32BE(off + 8 + len), crc32(buf.subarray(off + 4, off + 8 + len)), `${type} CRC`);
    (chunks[type] ||= []).push(data); off += 12 + len;
  }
  const w = chunks.IHDR[0].readUInt32BE(0); const h = chunks.IHDR[0].readUInt32BE(4);
  const raw = zlib.inflateSync(Buffer.concat(chunks.IDAT));
  assert.equal(raw.length, (1 + w) * h);
  return { w, h, px: (x, y) => raw[y * (1 + w) + 1 + x], filter: raw[0], depth: chunks.IHDR[0][8], color: chunks.IHDR[0][9] };
}

test('QR PNG: a valid 8-bit grayscale PNG whose pixels are exactly the QR matrix, scaled, with a white quiet zone', () => {
  const text = 'https://ops.example.com/estimate/0123456789012345678901234567890123456789012';
  const m = qrMatrix(text); const scale = 6; const border = 4;
  const png = decodePng(qrPng(text, { scale, border }));
  assert.equal(png.w, (m.length + border * 2) * scale); assert.equal(png.h, png.w);
  assert.equal(png.depth, 8); assert.equal(png.color, 0); assert.equal(png.filter, 0);
  assert.equal(png.px(0, 0), 255, 'the quiet zone is white');
  for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) {
    assert.equal(png.px((x + border) * scale + 3, (y + border) * scale + 2), m[y][x] ? 0 : 255, `module ${x},${y}`);
  }
  assert.equal(crc32(Buffer.from('123456789')), 0xCBF43926, 'the standard CRC-32 test vector');
});

test('QR SVG: a standalone svg with the same modules; different text gives a different code (fixture that must differ)', () => {
  const a = qrSvg('https://example.test/estimate/aaaa', { title: 'x' }); const b = qrSvg('https://example.test/estimate/bbbb', { title: 'x' });
  assert.match(a, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/); assert.notEqual(a, b);
  assert.notDeepEqual(qrPng('https://example.test/estimate/aaaa'), qrPng('https://example.test/estimate/bbbb'));
});

test('embed snippets: a sandboxed iframe on the embed route only, a script that builds the same frame, and a refusal of a bad token', () => {
  const token = newUrlToken();
  const frame = iframeSnippet('https://ops.example.com', token);
  assert.match(frame, new RegExp(`^<iframe src="https://centraltree\.pro/estimate/${token}/embed"`));
  assert.ok(frame.includes(`sandbox="${SANDBOX}"`));
  assert.match(SANDBOX, /allow-forms/); assert.match(SANDBOX, /allow-same-origin/);
  assert.match(SANDBOX, /allow-scripts/); assert.match(SANDBOX, /allow-downloads/); assert.match(SANDBOX, /allow-popups/);
  assert.doesNotMatch(SANDBOX, /allow-top-navigation/);
  assert.equal(scriptSnippet('https://ops.example.com', token), `<script src="https://ops.example.com/widgets/estimate.js" data-token="${token}" async></script>`);
  for (const bad of ['', 'short', `${token}"><script>`, 'x'.repeat(44)]) { assert.throws(() => iframeSnippet('https://ops.example.com', bad)); assert.throws(() => scriptSnippet('https://ops.example.com', bad)); }
  assert.match(token, TOKEN_RE);
});

test('embed loader and policies: the loader checks the token shape and sets the sandbox; only the embed policy allows other sites to frame', () => {
  const js = loaderJs();
  assert.match(js, /\[A-Za-z0-9_-\]\{43\}/); assert.match(js, /sandbox/); assert.match(js, /\/embed/);
  assert.doesNotThrow(() => new Function(js));
  assert.match(EMBED_CSP, /frame-ancestors \*/); assert.match(EMBED_CSP, /default-src 'none'/); assert.doesNotMatch(EMBED_CSP, /script-src|unsafe-eval/);
  assert.equal(PAGE_CSP, "frame-ancestors 'self'");
});
