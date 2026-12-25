import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanScanDraft, architecturePreview, scanDraftExport, acceptScan, nextDraftName, draftFailureCopy, snapshotScope } from '../public/field-scan-drafts.js';
import { roomFromScan, floorsFromScan } from '../public/field-roomscan.js';

const surface = (id, x = 0, z = 0) => ({ id, dims: [4, 2.5, 0], t: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 1.25, z, 1] });
const partial = () => ({ walls: [surface('w1'), surface('w2', 0, 3)], doors: [{ ...surface('door'), dims: [0.8, 2, 0], parent: 'w1' }], objects: [{ category: 'chair', secret: 'must not export furniture' }] });
const draft = (scan = partial()) => ({ id: 'draft-1', name: 'Bathroom north wall', scan });

test('an open wall set remains a named incomplete draft with original coordinates and no invented room', () => {
  const raw = draft(); const before = structuredClone(raw);
  const out = cleanScanDraft(raw);
  assert.ok(!out.error, out.error);
  assert.equal(out.draft.status, 'incomplete'); assert.equal(out.draft.segment, 'separate');
  assert.equal(out.draft.name, raw.name);
  assert.deepEqual(out.draft.scan.walls, raw.scan.walls);
  assert.match(roomFromScan(out.draft.scan).error, /at least 3/);
  assert.deepEqual(raw, before, 'normalization never mutates captured input');
  out.draft.scan.walls[0].dims[0] = 99;
  assert.equal(raw.scan.walls[0].dims[0], 4, 'draft owns a copy of geometry');
});

test('preview and export keep architectural openings and discard furniture and arbitrary metadata', () => {
  const out = cleanScanDraft({ ...draft(), status: 'complete', total_sf: 900, customer_token: 'do-not-copy' });
  const preview = architecturePreview(out.draft.scan);
  assert.deepEqual(preview.segments.map(x => x.kind), ['wall', 'wall', 'door']);
  assert.deepEqual(preview.segments[0].a, [-2, 0]); assert.deepEqual(preview.segments[0].b, [2, 0]);
  const exported = scanDraftExport(out.draft);
  assert.equal(exported.version, 1); assert.equal(exported.status, 'incomplete');
  assert.ok(!JSON.stringify(exported).includes('chair'));
  assert.ok(!JSON.stringify(exported).includes('do-not-copy'));
  assert.equal(exported.scan.doors[0].parent, 'w1');
  assert.deepEqual(cleanScanDraft(exported).draft, out.draft, 'export can be reimported after restart');
});

test('Apple-style dimensions and matrix columns are copied without rounding or joining', () => {
  const a = surface('apple');
  const scan = { walls: [{ identifier: 'apple', dimensions: { x: 4.123456, y: 2.5, z: 0 }, transform: [a.t.slice(0, 4), a.t.slice(4, 8), a.t.slice(8, 12), a.t.slice(12)] }] };
  const out = cleanScanDraft(draft(scan));
  assert.ok(!out.error, out.error); assert.equal(out.draft.scan.walls[0].dims[0], 4.123456);
  assert.equal(out.draft.scan.walls[0].t.length, 16);
  assert.equal(architecturePreview(out.draft.scan).segments.length, 1);
});

test('empty and geometrically invalid captures can be retained but cannot manufacture finalized area', () => {
  for (const walls of [[], [{ ...surface('zero'), dims: [0, 0, 0] }]]) {
    const out = cleanScanDraft(draft({ walls }));
    assert.ok(!out.error, out.error); assert.ok(roomFromScan(out.draft.scan).error);
    assert.equal(architecturePreview(out.draft.scan).segments.length, 0);
  }
  const out = cleanScanDraft(draft({ ...partial(), units: 'feet' }));
  assert.ok(!out.error, out.error); assert.match(roomFromScan(out.draft.scan).error, /meters/);
  assert.equal(architecturePreview(out.draft.scan).units, 'feet');
});

test('unsafe identifiers, malformed numeric data and oversized collections fail without coercion', () => {
  for (const raw of [{ ...draft(), id: '../other' }, { ...draft(), id: { toString: null } }, { ...draft(), name: '' }, { ...draft(), name: 'x'.repeat(121) }]) assert.ok(cleanScanDraft(raw).error);
  for (const value of [NaN, Infinity, null, true, '4']) {
    const raw = draft(); raw.scan.walls[0].dims[0] = value;
    assert.doesNotThrow(() => cleanScanDraft(raw)); assert.ok(cleanScanDraft(raw).error);
  }
  assert.ok(cleanScanDraft(draft({ walls: Array.from({ length: 257 }, (_, i) => surface(String(i))) })).error);
  assert.ok(cleanScanDraft(draft({ walls: [], doors: Array(1025).fill(surface('d')) })).error);
  assert.ok(cleanScanDraft(draft({ walls: [], windows: {} })).error);
  assert.throws(() => scanDraftExport({ ...draft(), name: '' }));
});

test('separate drafts keep their own coordinate frames and explicit incomplete designation', () => {
  const first = cleanScanDraft(draft({ walls: [surface('a', 100, 50)] })).draft;
  const second = cleanScanDraft({ ...draft({ walls: [surface('b', -20, -30)] }), id: 'draft-2', name: 'Hallway segment' }).draft;
  assert.deepEqual(architecturePreview(first.scan).segments[0].a, [98, 50]);
  assert.deepEqual(architecturePreview(second.scan).segments[0].a, [-22, -30]);
  assert.equal(first.status, 'incomplete'); assert.equal(second.status, 'incomplete');
});

function closedRoom() {
  const surf = (id, w, h, x, y, z, a, extra = {}) => {
    const c = Math.cos(a); const s = Math.sin(a);
    return { id, dims: [w, h, 0.1], t: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, x, y, z, 1], ...extra };
  };
  return {
    walls: [surf('N', 4, 2.5, 2, 1.25, 0, 0), surf('S', 4, 2.5, 2, 1.25, 3, 0), surf('E', 3, 2.5, 4, 1.25, 1.5, Math.PI / 2), surf('W', 3, 2.5, 0, 1.25, 1.5, Math.PI / 2)],
    doors: [surf('D1', 0.9, 2.0, 1, 1.0, 3, 0, { parent: 'S' })],
    objects: [{ category: 'toilet' }],
  };
}

test('a closed room stays a room, and an open wall set becomes one incomplete draft without furniture', () => {
  const closed = acceptScan(closedRoom(), { id: 'room-1', name: 'Kitchen' });
  assert.equal(closed.outcome, 'room');
  assert.equal(closed.room.row.appearance.attrs.name, 'Scanned room');
  const floor = acceptScan({ rooms: [closedRoom(), closedRoom()] }, { id: 'floor-1', name: 'Floor' });
  assert.equal(floor.outcome, 'floor');
  assert.equal(floor.floor.rooms.length, 2);
  assert.equal(floorsFromScan({ rooms: [] }).error != null, true);
  const open = acceptScan(partial(), { id: 'draft-9', name: 'North wall' });
  assert.equal(open.outcome, 'draft');
  assert.match(open.reason, /at least 3/);
  assert.equal(open.draft.status, 'incomplete');
  assert.equal(JSON.stringify(open.draft).includes('chair'), false);
  assert.equal(acceptScan(null).outcome, 'invalid');
  assert.equal(nextDraftName([{ name: 'Incomplete scan' }]), 'Incomplete scan 2');
});

test('a failed draft save is never described as saved, and device scope rejects a foreign id', () => {
  for (const [status, kind] of [[409, 'conflict'], [403, 'permission'], [0, 'failed']]) {
    const copy = draftFailureCopy(status, status === 409 ? 'This estimate changed. Reload before saving.' : 'Changing scan drafts needs permission.');
    assert.equal(copy.kind, kind);
    assert.match(copy.text, /not saved/i);
    assert.equal(copy.keep && copy.export && copy.retry, true);
  }
  assert.equal(draftFailureCopy(409, 'This estimate is locked and read-only.').kind, 'locked');
  assert.deepEqual(snapshotScope({ accountId: 4, workspaceId: 8, estimateId: 15 }), { accountId: '4', workspaceId: '8', estimateId: '15' });
  assert.ok(snapshotScope({ accountId: 0, workspaceId: 8, estimateId: 15 }).error);
  assert.ok(snapshotScope({ accountId: '../x', workspaceId: 8, estimateId: 15 }).error);
});
