// Room scan (RoomPlan) -> one Sketch room. No database. Fixtures are hand-built scans in meters; expected numbers are hand arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomFromScan, floorsFromScan, M_TO_FT } from '../public/field-roomscan.js';

const inch = (ft) => Math.round(ft * 12) / 12;
// A surface centred at (x, y, z) whose width runs along direction angle `a` (radians, in the x-z plane), as a column-major 4x4.
function surf(id, w, h, x, y, z, a, extra = {}) {
  const c = Math.cos(a); const s = Math.sin(a);
  return { id, dims: [w, h, 0.1], t: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, x, y, z, 1], ...extra };
}
// A 4 m x 3 m room, walls 2.5 m tall, floor at y = 0, turned by `turn` and moved by (ox, oz). Walls listed out of order on purpose.
function room({ turn = 0, ox = 0, oz = 0, flipWall = false } = {}) {
  const at = (x, z) => [ox + x * Math.cos(turn) - z * Math.sin(turn), oz + x * Math.sin(turn) + z * Math.cos(turn)];
  const wall = (id, w, x, z, a) => { const [px, pz] = at(x, z); return surf(id, w, 2.5, px, 1.25, pz, a + turn); };
  const walls = [
    wall('N', 4, 2, 0, 0), // z = 0, x 0..4
    wall('S', 4, 2, 3, flipWall ? Math.PI : 0), // z = 3
    wall('E', 3, 4, 1.5, Math.PI / 2), // x = 4
    wall('W', 3, 0, 1.5, Math.PI / 2), // x = 0
  ];
  const [dx, dz] = at(1, 3); const [wx, wz] = at(4, 1.5);
  return {
    walls,
    doors: [surf('D1', 0.9, 2.0, dx, 1.0, dz, turn, { parent: 'S' })], // door centred 1 m along the south wall
    windows: [surf('W1', 1.2, 1.0, wx, 1.5, wz, Math.PI / 2 + turn)], // no parent: found by distance; sill at 1.0 m
  };
}

test('a 4 x 3 m room becomes a 13\'1" x 9\'10" Sketch room with its door and window', () => {
  const out = roomFromScan(room(), { id: 'r1' });
  assert.ok(!out.error, out.error);
  const v = out.row.vertices_pt;
  assert.equal(v.length, 4);
  const L = inch(4 * M_TO_FT); const W = inch(3 * M_TO_FT);
  assert.ok(Math.abs(L - 13 - 1 / 12) < 1e-9 && Math.abs(W - 9 - 10 / 12) < 1e-9, 'inch rounding');
  const xs = v.map((p) => p[0]).sort((a, b) => a - b); const ys = v.map((p) => p[1]).sort((a, b) => a - b);
  assert.deepEqual([xs[0], xs[3], ys[0], ys[3]].map((n) => Math.round(n * 1e4) / 1e4), [0, Math.round(L * 1e4) / 1e4, 0, Math.round(W * 1e4) / 1e4]);
  assert.equal(out.ceiling_ft, 8.17); // 2.5 m = 8.2021 ft -> 8' 2" = 8.1667
  const a = out.row.appearance.attrs;
  assert.equal(a.kind, 'room'); assert.equal(a.ceiling_type, 'flat'); assert.equal(a.source, 'scan');
  const door = a.openings.find((o) => o.kind === 'door'); const win = a.openings.find((o) => o.kind === 'window');
  assert.ok(door && win, 'both placed');
  assert.equal(door.w_ft, 2.92); assert.equal(door.h_ft, 6.58); // 0.9 m = 2'11", 2.0 m = 6'7"
  assert.equal(win.w_ft, 3.92); assert.equal(win.h_ft, 3.25); assert.equal(win.from_floor_ft, 3.25); // 1.2 m = 47.2 in -> 3'11"; 1.0 m = 39.4 in -> 3'3"
  // The door sits on the wall that is 13'1" long, 1 m (3'3") from one end to its centre: its near edge is 3.28 - 1.46 = 1.82 ft from that end.
  const seg = (o) => { const p = v[o.seg]; const q = v[(o.seg + 1) % 4]; return Math.hypot(q[0] - p[0], q[1] - p[1]); };
  assert.ok(Math.abs(seg(door) - L) < 0.01, 'door on a long wall');
  assert.ok(Math.abs(seg(win) - W) < 0.01, 'window on a short wall');
  const near = Math.min(door.at_ft, L - door.at_ft - door.w_ft);
  assert.ok(Math.abs(near - 1.82) < 0.05, `door edge ${near}`);
  assert.deepEqual(out.warnings, []);
});

test('the same room scanned at an angle, far from the origin, with a wall reversed, gives the same plan', () => {
  const plain = roomFromScan(room());
  const turned = roomFromScan(room({ turn: 0.6, ox: 5, oz: -7, flipWall: true }));
  assert.ok(!turned.error, turned.error);
  const box = (v) => { const xs = v.map((p) => p[0]); const ys = v.map((p) => p[1]); return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map((n) => Math.round(n * 100) / 100); };
  assert.deepEqual(box(turned.row.vertices_pt), box(plain.row.vertices_pt));
  assert.equal(turned.row.appearance.attrs.openings.length, 2);
});

test('floor area and perimeter of the scanned outline match the room', () => {
  const out = roomFromScan(room());
  const v = out.row.vertices_pt;
  let area = 0; let per = 0;
  for (let i = 0; i < v.length; i++) { const p = v[i]; const q = v[(i + 1) % v.length]; area += p[0] * q[1] - q[0] * p[1]; per += Math.hypot(q[0] - p[0], q[1] - p[1]); }
  area = Math.abs(area / 2);
  assert.ok(Math.abs(area - (13 + 1 / 12) * (9 + 10 / 12)) < 0.01, `floor ${area}`);
  assert.ok(Math.abs(per - 2 * ((13 + 1 / 12) + (9 + 10 / 12))) < 0.01, `perimeter ${per}`);
});

test('Apple\'s own CapturedRoom keys and a nested 4x4 transform are read too', () => {
  const r = room();
  const apple = { walls: r.walls.map((w) => ({ identifier: w.id, dimensions: w.dims, transform: [w.t.slice(0, 4), w.t.slice(4, 8), w.t.slice(8, 12), w.t.slice(12, 16)] })), doors: r.doors.map((d) => ({ identifier: d.id, parentIdentifier: d.parent, dimensions: d.dims, transform: d.t })) };
  const out = roomFromScan(apple);
  assert.ok(!out.error, out.error);
  assert.equal(out.row.vertices_pt.length, 4);
  assert.equal(out.row.appearance.attrs.openings.length, 1);
});

test('a scan that does not close, or has too few walls, says so and makes no room', () => {
  const r = room();
  assert.match(roomFromScan({ walls: r.walls.slice(0, 2) }).error, /at least 3/);
  const open = { walls: [r.walls[0], r.walls[2], surf('far', 2, 2.5, 20, 1.25, 20, 0)] };
  assert.match(roomFromScan(open).error, /do not close/);
  assert.match(roomFromScan(null).error, /not a room scan/);
});

test('a door far from every wall is left out with a warning, not guessed', () => {
  const r = room();
  r.doors.push(surf('D2', 0.9, 2, 2, 1, 1.5, 0)); // middle of the room
  const out = roomFromScan(r);
  assert.equal(out.row.appearance.attrs.openings.length, 2);
  assert.match(out.warnings.join(' '), /could not be placed/);
});

test('invalid wall measurements and unsupported units fail without inventing a ceiling', () => {
  for (const bad of [null, false, '', '2.5', -1, 0, Infinity]) {
    const scan = room(); scan.walls[0].dims[1] = bad;
    assert.ok(roomFromScan(scan).error, `height ${String(bad)} must not produce a room`);
  }
  const scan = room(); scan.walls[0].t[12] = null;
  assert.ok(roomFromScan(scan).error, 'null coordinate is not zero');
  const scaled = room(); scaled.walls[0].t[0] = 2;
  assert.ok(roomFromScan(scaled).error, 'scaled transform must not silently normalize dimensions');
  assert.ok(roomFromScan({ ...room(), units: 'feet' }).error, 'never interpret declared feet as meters');
  assert.ok(!roomFromScan({ ...room(), units: 'meters' }).error);
});

test('invalid extra walls cannot be discarded to salvage an apparently valid room', () => {
  const scan = room(); scan.walls.push({ id: 'bad', dims: [3, 2, 0], t: [] });
  assert.ok(roomFromScan(scan).error);
  const duplicates = room(); duplicates.walls[1].id = duplicates.walls[0].id;
  assert.ok(roomFromScan(duplicates).error, 'ambiguous wall IDs cannot bind openings');
});

test('self-crossing and inch-collapsed outlines are rejected', () => {
  const polygon = points => ({ walls: points.map((a, i) => {
    const b = points[(i + 1) % points.length];
    return surf(String(i), Math.hypot(b[0] - a[0], b[1] - a[1]), 2.5, (a[0] + b[0]) / 2, 1.25, (a[1] + b[1]) / 2, Math.atan2(b[1] - a[1], b[0] - a[0]));
  }) });
  assert.ok(roomFromScan(polygon([[0, 0], [4, 3], [0, 3], [4, 0]])).error, 'bow tie is not a room');
  assert.ok(roomFromScan(polygon([[0, 0], [4, 0], [4, 0.001], [0, 0.001]])).error, 'rounded zero-area room');
  assert.ok(!roomFromScan(polygon([[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]])).error, 'valid concave room retained');
});

test('parent IDs do not override physical opening bounds or alignment', () => {
  const scan = room(); scan.doors = [
    surf('remote', 0.9, 2, 2, 1, 20, 0, { parent: 'S' }),
    surf('wide', 8, 2, 2, 1, 3, 0, { parent: 'S' }),
    surf('outside', 0.9, 2, 8, 1, 3, 0, { parent: 'S' }),
    surf('rotated', 0.9, 2, 2, 1, 3, Math.PI / 2, { parent: 'S' }),
    surf('tall', 0.9, 4, 2, 2, 3, 0, { parent: 'S' }),
    surf('below', 0.9, 2, 2, -2, 3, 0, { parent: 'S' }),
  ]; scan.windows = [];
  const out = roomFromScan(scan);
  assert.ok(!out.error, out.error);
  assert.deepEqual(out.row.appearance.attrs.openings, []);
  assert.match(out.warnings.join(' '), /6 .*could not be placed/);
});

test('bounded input avoids unbounded quadratic work and does not mutate scan', () => {
  const scan = room(); const before = JSON.stringify(scan);
  assert.ok(!roomFromScan(scan).error); assert.equal(JSON.stringify(scan), before);
  assert.ok(roomFromScan({ walls: Array.from({ length: 257 }, (_, i) => ({ ...scan.walls[0], id: String(i) })) }).error);
  assert.ok(roomFromScan({ ...scan, doors: Array(1025).fill(scan.doors[0]) }).error);
});

test('JSON identifier objects cannot throw or impersonate a wall association', () => {
  for (const value of [{ toString: null }, {}, [], true, 1.5, Infinity]) {
    const scan = room(); scan.walls[0].id = value;
    assert.doesNotThrow(() => roomFromScan(scan));
    assert.ok(roomFromScan(scan).error, 'invalid wall identifier rejects the scan');
    for (const field of ['id', 'parent']) {
      const openingScan = room(); openingScan.doors[0][field] = value;
      const out = roomFromScan(openingScan);
      assert.ok(!out.error, out.error);
      assert.equal(out.row.appearance.attrs.openings.filter(o => o.kind === 'door').length, 0);
      assert.match(out.warnings.join(' '), /could not be placed/);
    }
  }
  const native = room();
  native.walls[1].id = '83B9B242-A8F0-40D2-A9EB-9CE41647FF39'; native.doors[0].parent = native.walls[1].id;
  assert.equal(roomFromScan(native).row.appearance.attrs.openings.length, 2, 'native UUIDs accepted');
  const numeric = room(); numeric.walls[1].id = 0; numeric.doors[0].parent = 0;
  assert.equal(roomFromScan(numeric).row.appearance.attrs.openings.length, 2, 'integer ID zero remains a valid association');
});

function shift(scan, ox, oz) {
  const move = (s) => ({ ...s, t: s.t.map((n, i) => (i === 12 ? n + ox : i === 14 ? n + oz : n)) });
  return { ...scan, walls: scan.walls.map(move), doors: (scan.doors || []).map(move), windows: (scan.windows || []).map(move), objects: (scan.objects || []).map(move) };
}

test('two rooms on one floor keep their places, and a third that does not close is left out', () => {
  const east = shift(room(), 10, 0);
  east.walls[0].id = 'N2'; east.walls[1].id = 'S2'; east.walls[2].id = 'E2'; east.walls[3].id = 'W2';
  const open = { walls: room().walls.slice(0, 2) };
  const floor = floorsFromScan({ rooms: [room(), east, open] });
  assert.ok(!floor.error, floor.error);
  assert.equal(floor.rooms.length, 2);
  const minX = (row) => Math.min(...row.vertices_pt.map((p) => p[0]));
  const gap = minX(floor.rooms[1].row) - minX(floor.rooms[0].row);
  assert.ok(Math.abs(gap - inch(10 * M_TO_FT)) < 0.05, `east room should sit 10 m over, gap ${gap}`);
  assert.match(floor.warnings.join(' '), /Room 3/);
  assert.equal(floor.rooms[0].row.appearance.attrs.name, 'Scanned room 1');
  assert.equal(floor.rooms[1].row.appearance.attrs.name, 'Scanned room 2');
});

test('a toilet and a cabinet in the room become fixtures, and a chair does not', () => {
  const scan = room();
  scan.objects = [
    surf('T', 0.4, 0.4, 2, 0.2, 1.5, 0, { category: 'toilet', dims: [0.4, 0.4, 0.7] }),
    surf('C', 2, 0.9, 2, 0.45, 0.4, 0, { category: 'storage', dims: [2, 0.9, 0.6] }),
    surf('Chair', 0.5, 0.8, 2, 0.4, 1.5, 0, { category: 'chair', dims: [0.5, 0.8, 0.5] }),
  ];
  const out = roomFromScan(scan, { id: 'kit' });
  assert.ok(!out.error, out.error);
  const blocks = out.row.appearance.attrs.blocks;
  assert.equal(blocks.length, 2);
  const toilet = blocks.find((b) => b.fixture === 'toilet');
  const cabinet = blocks.find((b) => b.fixture === 'cabinet');
  assert.equal(toilet.name, 'Toilet');
  assert.equal(toilet.from_floor_ft, 0);
  assert.equal(cabinet.lf_ft, 6.58); // 2 m = 6'7"
  assert.equal(out.row.appearance.attrs.fixtures.find((f) => f.fixture === 'cabinet').lf_ft, 6.58);
  assert.equal(JSON.stringify(blocks).includes('chair'), false);
  assert.equal(JSON.stringify(out.row).includes('chair'), false);
});

test('Pixel corner measurements use metres, preserve concave outlines and keep rooms in one floor frame', async () => {
  const { outlineScan, checkOutline } = await import('../public/field-pixel-roomscan.js');
  const corners = [[0,0,0],[4,0,0],[4,0,3],[2,0,3],[2,0,2],[0,0,2]];
  const first = { name: 'Office', corners, closed: true, heightM: 2.6 };
  const east = { ...first, name: 'Kitchen', corners: corners.map(([x,y,z]) => [x + 6,y,z]) };
  const result = floorsFromScan({ rooms: [outlineScan(first), outlineScan(east)] });
  assert.equal(result.rooms?.length, 2, result.error);
  assert.equal(result.rooms[0].walls, 6);
  assert.ok(Math.abs(result.rooms[0].ceiling_ft - 2.6 * M_TO_FT) < .05);
  const left = room => Math.min(...room.row.vertices_pt.map(([x]) => x));
  assert.ok(Math.abs(Math.abs(left(result.rooms[0]) - left(result.rooms[1])) - 6 * M_TO_FT) < .1);
  assert.match(checkOutline([[0,0,0],[3,0,3],[0,0,3],[3,0,0]]), /cross|overlap/i);
  assert.throws(() => outlineScan({ ...first, heightM: null }), /ceiling height/i);
});

test('Pixel open walls have no closing segment; camera hits require a tracked horizontal surface at the correct level', async () => {
  const { outlineScan, targetPoint } = await import('../public/field-pixel-roomscan.js');
  const open = { corners:[[0,0,0],[3,0,0],[3,0,2]], heightM:null, closed:false };
  const partial = outlineScan(open);
  assert.equal(partial.walls.length, 2);
  assert.equal(partial.walls[0].dims[1], 0);
  assert.ok(roomFromScan(partial).error);
  const matrix = [1,0,0,0,0,1,0,0,0,0,1,0,2,0,3,1];
  const hit = { transform:{matrix} };
  assert.deepEqual(targetPoint(hit, 1.5, 0, false), [2,0,3]);
  assert.equal(targetPoint({...hit, emulatedPosition:true}, 1.5, 0, false), null);
  assert.equal(targetPoint(hit, 1.5, 1, false), null);
  matrix[5] = 0;
  assert.equal(targetPoint(hit, 1.5, 0, false), null);
  matrix[5] = -1; matrix[13] = 2.55;
  assert.deepEqual(targetPoint(hit, 1.5, 0, true), [2,2.55,3]);
});

test('a resumed Pixel scan remeasures a known wall to recover translation, elevation and heading', async () => {
  const { alignmentWall, alignToWall } = await import('../public/field-pixel-roomscan.js');
  const corners = [[10,.5,2],[10,.5,6],[8,.5,6]];
  const wall = alignmentWall([{ name:'Passage', corners, closed:false }, { corners:[] }]);
  assert.equal(wall.name,'Passage');
  assert.equal(wall.a,0); assert.equal(wall.b,1);
  assert.equal(alignmentWall([{ corners:[[0,0,0],[.2,0,0]] }]), null);
  assert.equal(alignToWall(wall,[1,-1,1],[1.1,-1,1]), null, 'two nearby marks cannot align a four-meter wall');
  const transform = alignToWall(wall,[1,-1,1],[5,-1,1]);
  assert.deepEqual(transform([1,-1,1]),corners[0]);
  assert.deepEqual(transform([5,-1,1]),corners[1]);
  assert.deepEqual(transform([5,-1,3]),corners[2]);
  assert.deepEqual(transform([5,1.5,3]),[8,3,6]);
});
