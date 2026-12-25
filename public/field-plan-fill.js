// public/field-plan-fill.js - Bluebeam BB-A13 "magic fill": flood fill on a plan page's raster bitmap, traced back into a
// polygon. Pure: no DOM, no Node imports. The input is raw RGBA pixels (the camera-core precedent), so the browser editor
// (field-plan.js, pixels from an offscreen canvas) and the Node tests (synthetic bitmaps, a rasterised fixture page) run
// the same code.
//
// "Ink" (the barrier) is dark linework: a pixel whose luminance is under the threshold. Plan rasters are black/grey lines
// on white at ~150 DPI, so the default threshold sits halfway; anti-aliased edge pixels land on the ink side, which keeps
// thin JPEG lines sealed. The fill is 4-connected, so an 8-connected (diagonal) drawn line still blocks it.
//
// Gap closing (the Dec 1 live-acceptance fix): ink alone is not the whole barrier. When the editor's bitmap is a degraded
// decode (a downscaled decode upscaled back to full size), a thin light line blurs into a soft band whose core rises
// ABOVE the ink threshold while the heavier border survives — the fill then leaks across the line and returns the whole
// room (298,317 sq ft for one triangle of the test fixture). So a pixel that is not paper-white and has linework support
// (a darker-than-paper pixel) within gapReach on BOTH sides of an axis is also a barrier: it sits inside a line, not in a
// region. A pixel at a true region boundary has support on one side only and stays fillable, so clean rasters measure
// exactly as before. Bluebeam's Dynamic Fill calls the same idea gap tolerance.
//
// Results are in raster pixels: ringPx / cutoutsPx are [x, y] points on pixel-corner coordinates (pixel (i, j) covers
// [i, i+1] x [j, j+1]), ready for pxToPt in field-plan-coords.js. The outer ring is simplified (Douglas-Peucker) to at
// most maxVertices points; enclosed non-filled islands inside the region (an ink column drawn in a room, say) come back
// as cutoutsPx loops, one per island.

const DEFAULTS = { threshold: 160, seedRadius: 8, tolerance: 1.5, maxVertices: 300, leakFraction: 0.9, minPixels: 16, minHoleArea: 4, gapClose: true, supportThreshold: 235, gapThreshold: 248, gapReach: 2 };

export function isInk(rgba, i, threshold = DEFAULTS.threshold) {
  if (rgba[i + 3] < 128) return false; // transparent is paper, not linework
  const lum = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
  return lum < threshold;
}

// The seed may land on a line (a fat finger on a 2 px line): search outward for the nearest fillable pixel.
// Offsets are pre-sorted by distance so the first hit is the closest one.
function seedOffsets(radius) {
  const out = [];
  for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) out.push([dx, dy, dx * dx + dy * dy]);
  return out.sort((a, b) => a[2] - b[2] || a[1] - b[1] || a[0] - b[0]);
}

export function findSeed(rgba, width, height, seedPx, opts = {}) {
  const threshold = opts.threshold ?? DEFAULTS.threshold;
  const radius = opts.seedRadius ?? DEFAULTS.seedRadius;
  const sx = Math.round(Number(seedPx?.[0])), sy = Math.round(Number(seedPx?.[1]));
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  for (const [dx, dy] of seedOffsets(radius)) {
    const x = sx + dx, y = sy + dy;
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    if (!isInk(rgba, (y * width + x) * 4, threshold)) return [x, y];
  }
  return null;
}

// The barrier map the fill walks against: ink pixels, plus gap-closed pixels (see the header note). A gap pixel is
// opaque, not paper (luminance under gapThreshold), and has support — an opaque pixel darker than supportThreshold —
// within gapReach on both sides along the x or the y axis. Transparent pixels are paper: never ink, never support.
function barrierMap(rgba, width, height, opts = {}) {
  const threshold = opts.threshold ?? DEFAULTS.threshold;
  const n = width * height;
  const lum = new Float32Array(n);
  const ink = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (rgba[i + 3] < 128) { lum[p] = 255; continue; }
    lum[p] = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
    if (lum[p] < threshold) ink[p] = 1;
  }
  if (opts.gapClose === false || opts.gapClose === 0) return ink;
  const supportT = opts.supportThreshold ?? DEFAULTS.supportThreshold;
  const gapT = opts.gapThreshold ?? DEFAULTS.gapThreshold;
  const reach = Math.max(1, Math.round(opts.gapReach ?? DEFAULTS.gapReach));
  const support = (x, y) => { const p = y * width + x; return rgba[p * 4 + 3] >= 128 && lum[p] < supportT; };
  const barrier = new Uint8Array(ink);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    if (barrier[p] || rgba[p * 4 + 3] < 128 || lum[p] >= gapT) continue;
    // Support anywhere within reach on BOTH sides of the x axis or of the y axis: this pixel is inside linework.
    let l = false, r = false, u = false, dn = false;
    for (let d = 1; d <= reach && !(l && r && u && dn); d++) {
      if (!l && x - d >= 0 && support(x - d, y)) l = true;
      if (!r && x + d < width && support(x + d, y)) r = true;
      if (!u && y - d >= 0 && support(x, y - d)) u = true;
      if (!dn && y + d < height && support(x, y + d)) dn = true;
    }
    if ((l && r) || (u && dn)) barrier[p] = 1;
  }
  return barrier;
}

// The seed search over a barrier map (same nearest-first order as findSeed): the seed may sit inside a blurred line
// band, so it nudges to the nearest pixel the fill can actually start from.
function findSeedOnBarrier(barrier, width, height, seedPx, radius) {
  const sx = Math.round(Number(seedPx?.[0])), sy = Math.round(Number(seedPx?.[1]));
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  for (const [dx, dy] of seedOffsets(radius)) {
    const x = sx + dx, y = sy + dy;
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    if (!barrier[y * width + x]) return [x, y];
  }
  return null;
}

// Scanline flood fill from the (nudged) seed over non-barrier pixels. Returns { mask, count, seed, touchesEdge } or null when
// no fillable pixel sits within the seed search radius.
export function floodMask(rgba, width, height, seedPx, opts = {}) {
  const barrier = barrierMap(rgba, width, height, opts);
  const seed = findSeedOnBarrier(barrier, width, height, seedPx, opts.seedRadius ?? DEFAULTS.seedRadius);
  if (!seed) return null;
  const mask = new Uint8Array(width * height);
  const inkAt = (x, y) => barrier[y * width + x] === 1;
  let count = 0, touchesEdge = false;
  const stack = [seed];
  while (stack.length) {
    let [x, y] = stack.pop();
    while (x >= 0 && !mask[y * width + x] && !inkAt(x, y)) x--; // walk to the span's left end
    x++;
    let spanUp = false, spanDown = false;
    while (x < width && !mask[y * width + x] && !inkAt(x, y)) {
      mask[y * width + x] = 1;
      count++;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true;
      for (const [dy, was] of [[-1, spanUp], [1, spanDown]]) {
        const ny = y + dy;
        const open = ny >= 0 && ny < height && !mask[ny * width + x] && !inkAt(x, ny);
        if (open && !was) stack.push([x, ny]);
        if (dy < 0) spanUp = open; else spanDown = open;
      }
      x++;
    }
  }
  return { mask, count, seed, touchesEdge };
}

// Trace every boundary loop of the filled mask as pixel-corner points. Each filled pixel contributes a directed edge for
// every side whose neighbour is not filled, directed so the filled pixel stays on the right of travel; chaining those
// edges with a right-hand rule (sharpest right turn first) walks each loop exactly once, saddles included. The largest
// loop is the outer ring; the rest bound enclosed non-filled islands.
function traceLoops(mask, width, height) {
  const edges = new Map(); // "x,y" of the edge start -> [edge index]
  const list = []; // [x0, y0, x1, y1]
  const add = (x0, y0, x1, y1) => {
    const key = `${x0},${y0}`;
    if (!edges.has(key)) edges.set(key, []);
    edges.get(key).push(list.length);
    list.push([x0, y0, x1, y1]);
  };
  const filled = (x, y) => x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!filled(x, y)) continue;
    if (!filled(x, y - 1)) add(x, y, x + 1, y); // top
    if (!filled(x + 1, y)) add(x + 1, y, x + 1, y + 1); // right
    if (!filled(x, y + 1)) add(x + 1, y + 1, x, y + 1); // bottom
    if (!filled(x - 1, y)) add(x, y + 1, x, y); // left
  }
  const used = new Uint8Array(list.length);
  const loops = [];
  // Turn preference for the wall follower, by (incoming dir, candidate dir): right turn, straight, left, back.
  const turnRank = (d, c) => {
    if (c[0] === -d[1] && c[1] === d[0]) return 0; // right (y-down screen space)
    if (c[0] === d[0] && c[1] === d[1]) return 1;
    if (c[0] === d[1] && c[1] === -d[0]) return 2;
    return 3;
  };
  for (let start = 0; start < list.length; start++) {
    if (used[start]) continue;
    const loop = [];
    let e = start;
    let dir = null;
    while (e !== -1 && !used[e]) {
      used[e] = 1;
      const [x0, y0, x1, y1] = list[e];
      loop.push([x0, y0]);
      const d = [Math.sign(x1 - x0), Math.sign(y1 - y0)];
      const nexts = (edges.get(`${x1},${y1}`) || []).filter((i) => !used[i]);
      if (!nexts.length) { e = -1; break; }
      e = dir === null ? nexts[0] : nexts.sort((a, b) => turnRank(d, [Math.sign(list[a][2] - list[a][0]), Math.sign(list[a][3] - list[a][1])]) - turnRank(d, [Math.sign(list[b][2] - list[b][0]), Math.sign(list[b][3] - list[b][1])]))[0];
      dir = d;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

function signedArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x, y] = ring[i], [nx, ny] = ring[(i + 1) % ring.length];
    a += x * ny - nx * y;
  }
  return a / 2;
}

// Douglas-Peucker on an open chain (iterative, endpoints kept).
function dpOpen(points, tolerance) {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop();
    const [ax, ay] = points[lo], [bx, by] = points[hi];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let far = -1, farD = tolerance;
    for (let i = lo + 1; i < hi; i++) {
      const [px, py] = points[i];
      const d = len2 ? Math.abs((px - ax) * dy - (py - ay) * dx) / Math.sqrt(len2) : Math.hypot(px - ax, py - ay);
      if (d > farD) { farD = d; far = i; }
    }
    if (far > 0) { keep[far] = 1; stack.push([lo, far], [far, hi]); }
  }
  return points.filter((_, i) => keep[i]);
}

// Simplify a closed ring: split it at the point farthest from the first point, DP both arcs, rejoin, then drop
// collinear points. The result keeps the ring's first point and never repeats it at the end.
export function simplifyRing(ring, tolerance = DEFAULTS.tolerance) {
  const pts = [];
  for (const p of ring) {
    const last = pts[pts.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push([p[0], p[1]]);
  }
  if (pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  if (pts.length <= 3) return pts;
  let far = 1, farD = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
    if (d > farD) { farD = d; far = i; }
  }
  const arcA = dpOpen([...pts.slice(0, far + 1)], tolerance);
  const arcB = dpOpen([...pts.slice(far), pts[0]], tolerance);
  const joined = [...arcA, ...arcB.slice(1, -1)];
  // Drop collinear points (a vertex whose neighbours and itself sit on one straight line carries no shape).
  const out = [];
  for (let i = 0; i < joined.length; i++) {
    const prev = joined[(i + joined.length - 1) % joined.length], p = joined[i], next = joined[(i + 1) % joined.length];
    const cross = (p[0] - prev[0]) * (next[1] - p[1]) - (p[1] - prev[1]) * (next[0] - p[0]);
    const dot = (p[0] - prev[0]) * (next[0] - p[0]) + (p[1] - prev[1]) * (next[1] - p[1]);
    if (cross === 0 && dot > 0 && joined.length - out.length > 3) continue;
    out.push(p);
  }
  return out.length >= 3 ? out : joined;
}

// floodRegion(rgba, width, height, seedPx, opts?) ->
//   { ok: true, ringPx, cutoutsPx, pixelArea, bboxPx } | { ok: false, reason: 'seed-on-linework' | 'region-not-closed' | 'region-too-small' }
export function floodRegion(rgba, width, height, seedPx, opts = {}) {
  const maxVertices = opts.maxVertices ?? DEFAULTS.maxVertices;
  if (!rgba || !(width > 0) || !(height > 0) || rgba.length < width * height * 4) return { ok: false, reason: 'seed-on-linework' };
  const fill = floodMask(rgba, width, height, seedPx, opts);
  if (!fill) return { ok: false, reason: 'seed-on-linework' };
  if (fill.touchesEdge || fill.count > (opts.leakFraction ?? DEFAULTS.leakFraction) * width * height) return { ok: false, reason: 'region-not-closed' };
  if (fill.count < (opts.minPixels ?? DEFAULTS.minPixels)) return { ok: false, reason: 'region-too-small' };
  const loops = traceLoops(fill.mask, width, height)
    .map((ring) => ({ ring, area: signedArea(ring) }))
    .sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  if (!loops.length) return { ok: false, reason: 'region-too-small' };
  const simplifyTo = (ring) => {
    let tol = opts.tolerance ?? DEFAULTS.tolerance;
    let out = simplifyRing(ring, tol);
    while (out.length > maxVertices && tol < 512) { tol *= 1.6; out = simplifyRing(ring, tol); }
    return out;
  };
  const ringPx = simplifyTo(loops[0].ring);
  if (ringPx.length < 3 || !signedArea(ringPx)) return { ok: false, reason: 'region-too-small' };
  const cutoutsPx = loops.slice(1)
    .filter((l) => Math.abs(l.area) >= (opts.minHoleArea ?? DEFAULTS.minHoleArea))
    .map((l) => simplifyTo(l.ring))
    .filter((r) => r.length >= 3 && signedArea(r));
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!fill.mask[y * width + x]) continue;
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
  }
  return { ok: true, ringPx, cutoutsPx, pixelArea: fill.count, bboxPx: [x0, y0, x1 + 1, y1 + 1] };
}
