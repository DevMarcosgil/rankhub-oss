// test/crm.lane-l.pure.test.js - lane L: pure helpers (no database): the zip writer and the card page text parsers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipStore, zipName, crc32 } from '../src/util/zip-store.js';
import { parseLinks, parseHours } from '../src/crm/card-pages.js';
import { looksMedia, typeOfMedia } from '../src/crm/media-library.js';

test('crc32 matches the known value for "123456789"', () => { assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926); });
test('zip names are flat, safe and unique', () => {
  const taken = new Set();
  assert.equal(zipName('../../etc/passwd', taken), 'passwd');
  assert.equal(zipName('a.png', taken), 'a.png');
  assert.equal(zipName('A.png', taken), 'A (2).png');
  assert.equal(zipName('we:ird*name?.png', taken), 'we_ird_name_.png');
});
test('zipStore writes a readable stored archive', () => {
  const z = zipStore([{ name: 'a.txt', data: Buffer.from('hello') }, { name: 'b.txt', data: Buffer.from('world') }]);
  assert.equal(z.readUInt32LE(0), 0x04034b50);
  const end = z.lastIndexOf(Buffer.from('504b0506', 'hex'));
  assert.equal(z.readUInt16LE(end + 10), 2);
  assert.ok(z.includes(Buffer.from('hello')));
});
test('card links and hours: valid text parses, bad text is a plain 400', () => {
  assert.deepEqual(parseLinks('A | https://example.com/x').map((l) => l.label), ['A']);
  assert.throws(() => parseLinks('A | ftp://example.com'), /http/);
  assert.throws(() => parseLinks(Array.from({ length: 9 }, (_, i) => `L${i} | https://example.com`).join('\n')), /up to 8/);
  assert.deepEqual(parseHours('sat 10am-2pm\nMonday: 9-5').map((h) => h.day), ['Mon', 'Sat']);
  assert.throws(() => parseHours('Funday 9-5'), /day/);
});
test('heic and zip need their first bytes; the staff list only has them through the flag', () => {
  assert.equal(looksMedia('heic', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic')])), true);
  assert.equal(looksMedia('heic', Buffer.from('not a photo at all')), false);
  assert.equal(looksMedia('zip', Buffer.from('504b0304aa', 'hex')), true);
  assert.equal(looksMedia('zip', Buffer.from('MZ')), false);
  assert.throws(() => typeOfMedia('a.heic', 'staff'), /not allowed/); // flag off in this process
});
