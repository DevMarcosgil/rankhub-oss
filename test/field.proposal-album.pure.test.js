// test/field.proposal-album.pure.test.js — Roofr L3 (RX-w8-08 / RX-w3-26): the images-per-page layout of a Photos section (1, 2, 4, 6; classic when none;
// a new section starts at 4; a template default is copied with the section). Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const S = await import('../src/field/proposal-sections.js');


test('RX-w8-08 photo layout: 1, 2, 4 or 6 images per page on the Photos section; classic when none', () => {
  assert.deepEqual(S.PHOTO_LAYOUTS, [1, 2, 4, 6]);
  assert.equal(S.DEFAULT_PHOTO_LAYOUT, 4);
  const base = S.defaultSections();
  assert.equal(S.planOf(base).photoPerPage, null, 'a proposal made before this keeps the classic layout');
  for (const n of [1, 2, 4, 6]) {
    const list = S.applyOp(base, { op: 'layout', section_id: 'photos', per_page: String(n) });
    assert.equal(list.find(s => s.type === 'photos').per_page, n);
    assert.equal(S.planOf(list).photoPerPage, n);
    assert.equal(S.resolveSections(JSON.stringify(list)).find(s => s.type === 'photos').per_page, n, 'survives a save and a read');
  }
  assert.throws(() => S.applyOp(base, { op: 'layout', section_id: 'photos', per_page: '3' }), /one of: 1, 2, 4, 6/);
  assert.throws(() => S.applyOp(base, { op: 'layout', section_id: 'photos', per_page: '<script>' }), /one of/);
  assert.throws(() => S.applyOp(base, { op: 'layout', section_id: 'intro', per_page: '2' }), /Only the Photos section/);
  const two = S.applyOp(base, { op: 'layout', section_id: 'photos', per_page: '2' });
  assert.equal(S.applyOp(two, { op: 'layout', section_id: 'photos', per_page: '' }).find(s => s.type === 'photos').per_page, undefined, 'blank goes back to classic');
  assert.equal(S.applyOp(two, { op: 'layout', section_id: 'photos', per_page: 'classic' }).find(s => s.type === 'photos').per_page, undefined);
  assert.equal(S.resolveSections([{ id: 'photos', type: 'photos', name: 'Photos', visible: true, per_page: 9 }]).find(s => s.type === 'photos').per_page, undefined, 'a stored value outside the four is dropped');
  assert.equal(S.planOf(S.applyOp(two, { op: 'hide', section_id: 'photos' })).photoPerPage, null, 'a hidden Photos section has no layout to draw');
});

test('RX-w8-08 a Photos section added now starts at 4 per page; the layout is copied with the section (a template default reaches its proposals)', () => {
  const noPhotos = S.applyOp(S.defaultSections(), { op: 'remove', section_id: 'photos' });
  const added = S.applyOp(noPhotos, { op: 'add', type: 'photos' });
  assert.equal(added.at(-1).per_page, 4);
  assert.equal(S.applyOp(noPhotos, { op: 'add', type: 'photos', per_page: '6' }).at(-1).per_page, 6);
  assert.equal(S.applyOp(noPhotos, { op: 'add', type: 'photos', per_page: '7' }).at(-1).per_page, 4, 'an unknown value falls back to the default');
  // A template's list goes into a proposal through resolveSections (proposals.js createProposal): the choice must survive that.
  const template = S.applyOp(S.defaultSections(), { op: 'layout', section_id: 'photos', per_page: '2' });
  const copy = S.resolveSections(template).filter(sec => sec.type !== 'pdf');
  assert.equal(S.planOf(copy).photoPerPage, 2);
});
