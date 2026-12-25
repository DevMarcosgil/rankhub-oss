// GHL parity lane 12 (2026-10-19), Countdown timers: an animated GIF of a ticking countdown, drawn and encoded here with
// no dependency (a small 5x7 pixel font, a 4-colour palette, LZW). The GIF has one frame per second for up to 60 seconds;
// each frame after the first stores only the rectangle that changed, so a minute of ticking is a few kilobytes.
// Pure: Buffer in, Buffer out. test/ghl-countdown.pure.test.js decodes what this writes and checks the pixels.

const GLYPHS = {
  '0': '.###.|#...#|#..##|#.#.#|##..#|#...#|.###.', '1': '..#..|.##..|..#..|..#..|..#..|..#..|.###.', '2': '.###.|#...#|....#|...#.|..#..|.#...|#####',
  '3': '.###.|#...#|....#|..##.|....#|#...#|.###.', '4': '...#.|..##.|.#.#.|#..#.|#####|...#.|...#.', '5': '#####|#....|####.|....#|....#|#...#|.###.',
  '6': '..##.|.#...|#....|####.|#...#|#...#|.###.', '7': '#####|....#|...#.|..#..|.#...|.#...|.#...', '8': '.###.|#...#|#...#|.###.|#...#|#...#|.###.',
  '9': '.###.|#...#|#...#|.####|....#|...#.|.##..',
  A: '.###.|#...#|#...#|#####|#...#|#...#|#...#', B: '####.|#...#|#...#|####.|#...#|#...#|####.', C: '.###.|#...#|#....|#....|#....|#...#|.###.',
  D: '####.|#...#|#...#|#...#|#...#|#...#|####.', E: '#####|#....|#....|####.|#....|#....|#####', F: '#####|#....|#....|####.|#....|#....|#....',
  G: '.###.|#...#|#....|#.###|#...#|#...#|.####', H: '#...#|#...#|#...#|#####|#...#|#...#|#...#', I: '.###.|..#..|..#..|..#..|..#..|..#..|.###.',
  J: '..###|...#.|...#.|...#.|...#.|#..#.|.##..', K: '#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#', L: '#....|#....|#....|#....|#....|#....|#####',
  M: '#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#', N: '#...#|#...#|##..#|#.#.#|#..##|#...#|#...#', O: '.###.|#...#|#...#|#...#|#...#|#...#|.###.',
  P: '####.|#...#|#...#|####.|#....|#....|#....', Q: '.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#', R: '####.|#...#|#...#|####.|#.#..|#..#.|#...#',
  S: '.####|#....|#....|.###.|....#|....#|####.', T: '#####|..#..|..#..|..#..|..#..|..#..|..#..', U: '#...#|#...#|#...#|#...#|#...#|#...#|.###.',
  V: '#...#|#...#|#...#|#...#|#...#|.#.#.|..#..', W: '#...#|#...#|#...#|#.#.#|#.#.#|##.##|#...#', X: '#...#|#...#|.#.#.|..#..|.#.#.|#...#|#...#',
  Y: '#...#|#...#|.#.#.|..#..|..#..|..#..|..#..', Z: '#####|....#|...#.|..#..|.#...|#....|#####',
  ':': '.....|..#..|..#..|.....|..#..|..#..|.....', '.': '.....|.....|.....|.....|.....|.##..|.##..', '!': '..#..|..#..|..#..|..#..|..#..|.....|..#..',
  '-': '.....|.....|.....|#####|.....|.....|.....', ',': '.....|.....|.....|.....|.##..|..#..|.#...', "'": '..#..|..#..|.#...|.....|.....|.....|.....',
  '?': '.###.|#...#|....#|...#.|..#..|.....|..#..', '/': '....#|....#|...#.|..#..|.#...|#....|#....', '%': '##..#|##..#|...#.|..#..|.#...|#..##|#..##',
  ' ': '.....|.....|.....|.....|.....|.....|.....',
};
const FONT = new Map(Object.entries(GLYPHS).map(([ch, rows]) => [ch, rows.split('|').map((r) => [...r].map((c) => (c === '#' ? 1 : 0)))]));
export const GLYPH_CHARS = [...FONT.keys()].join('');
// Characters the font cannot draw become spaces; letters are drawn upper case.
export const drawable = (s) => String(s ?? '').toUpperCase().split('').map((c) => (FONT.has(c) ? c : ' ')).join('');

export const hexRgb = (hex) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')); if (!m) return null; const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };

function canvas(w, h) { return { w, h, px: new Uint8Array(w * h) }; }
function glyph(cv, ch, x0, y0, scale, color) {
  const g = FONT.get(ch) || FONT.get(' ');
  for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) if (g[r][c]) {
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const x = x0 + c * scale + dx; const y = y0 + r * scale + dy;
      if (x >= 0 && x < cv.w && y >= 0 && y < cv.h) cv.px[y * cv.w + x] = color;
    }
  }
}
const textWidth = (s, scale) => (s.length ? s.length * 6 * scale - scale : 0);
function text(cv, s, cx, y, scale, color) {
  const t = drawable(s);
  let x = Math.round(cx - textWidth(t, scale) / 2);
  for (const ch of t) { glyph(cv, ch, x, y, scale, color); x += 6 * scale; }
}

// Seconds to d/h/m/s. Negative or NaN counts as zero.
export function parts(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return { total, d: Math.floor(total / 86400), h: Math.floor((total % 86400) / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 };
}
export const sizeFor = (width) => { const w = Math.max(200, Math.min(600, Math.round(Number(width) || 480))); return { w, h: Math.round(w * 0.26) }; };

// One frame as palette indexes: 0 background, 1 numbers, 2 labels.
export function drawFrame(remainingMs, { width = 480, showDays = true, expiredText = 'OFFER ENDED', labels = ['DAYS', 'HRS', 'MINS', 'SECS'] } = {}) {
  const { w, h } = sizeFor(width);
  const cv = canvas(w, h);
  const p = parts(remainingMs);
  if (remainingMs <= 0) {
    const t = drawable(expiredText || 'OFFER ENDED').slice(0, 24);
    let scale = Math.max(1, Math.floor((h * 0.4) / 7));
    while (scale > 1 && textWidth(t, scale) > w - 16) scale--;
    text(cv, t, w / 2, Math.round((h - 7 * scale) / 2), scale, 1);
    return cv;
  }
  const two = (n) => String(n).padStart(2, '0');
  const cols = showDays ? [[two(Math.min(99, p.d)), labels[0]], [two(p.h), labels[1]], [two(p.m), labels[2]], [two(p.s), labels[3]]] : [[two(p.h + p.d * 24 > 99 ? 99 : p.h + p.d * 24), labels[1]], [two(p.m), labels[2]], [two(p.s), labels[3]]];
  const n = cols.length;
  const sNum = Math.max(2, Math.floor((h * 0.45) / 7));
  const sLab = Math.max(1, Math.floor(sNum / 3));
  const content = 7 * sNum + sNum + 7 * sLab;
  const top = Math.round((h - content) / 2);
  const bw = w / n;
  cols.forEach(([num, label], i) => {
    const cx = bw * i + bw / 2;
    text(cv, num, cx, top, sNum, 1);
    text(cv, label, cx, top + 8 * sNum, sLab, 2);
    if (i > 0) glyph(cv, ':', Math.round(bw * i - 2.5 * sNum), top, sNum, 1);
  });
  return cv;
}

// ---------------------------------------------------------------- GIF writer
function lzw(indexes, minCode = 2) {
  const clear = 1 << minCode; const eoi = clear + 1;
  const out = []; let cur = 0; let nbits = 0;
  const emit = (code, size) => { cur |= code << nbits; nbits += size; while (nbits >= 8) { out.push(cur & 255); cur >>>= 8; nbits -= 8; } };
  let size = minCode + 1; let next = eoi + 1;
  let dict = new Map();
  emit(clear, size);
  let prefix = indexes[0];
  for (let i = 1; i < indexes.length; i++) {
    const c = indexes[i]; const key = (prefix << 8) | c;
    const hit = dict.get(key);
    if (hit !== undefined) { prefix = hit; continue; }
    emit(prefix, size);
    if (next < 4096) {
      dict.set(key, next++);
      if (next - 1 === (1 << size) && size < 12) size++;
    } else { emit(clear, size); dict = new Map(); size = minCode + 1; next = eoi + 1; }
    prefix = c;
  }
  emit(prefix, size);
  emit(eoi, size);
  if (nbits > 0) out.push(cur & 255);
  return Buffer.from(out);
}
const subBlocks = (buf) => { const parts = []; for (let i = 0; i < buf.length; i += 255) { const chunk = buf.subarray(i, i + 255); parts.push(Buffer.from([chunk.length]), chunk); } parts.push(Buffer.from([0])); return Buffer.concat(parts); };
const u16 = (n) => Buffer.from([n & 255, (n >> 8) & 255]);

// frames: [{ w, h, px }] all the same size. palette: three [r,g,b] (background, numbers, labels). delay in 1/100 s.
export function encodeGif(frames, palette, { delay = 100, loop = false } = {}) {
  const { w, h } = frames[0];
  const pal = Buffer.alloc(12);
  [palette[0], palette[1], palette[2], palette[1]].forEach((c, i) => pal.set(c, i * 3));
  const chunks = [Buffer.from('GIF89a'), u16(w), u16(h), Buffer.from([0x81, 0, 0]), pal];
  if (loop) chunks.push(Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0]));
  let prev = null;
  for (const f of frames) {
    let x0 = 0; let y0 = 0; let x1 = w - 1; let y1 = h - 1;
    if (prev) {
      x0 = w; y0 = h; x1 = -1; y1 = -1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (f.px[y * w + x] !== prev.px[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0) { x0 = 0; y0 = 0; x1 = 0; y1 = 0; }
    }
    const rw = x1 - x0 + 1; const rh = y1 - y0 + 1;
    const rect = new Uint8Array(rw * rh);
    for (let y = 0; y < rh; y++) rect.set(f.px.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + rw), y * rw);
    chunks.push(Buffer.from([0x21, 0xf9, 4, 0x04, delay & 255, (delay >> 8) & 255, 0, 0]));
    chunks.push(Buffer.from([0x2c]), u16(x0), u16(y0), u16(rw), u16(rh), Buffer.from([0, 2]), subBlocks(lzw(rect, 2)));
    prev = f;
  }
  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}

// The whole countdown image. remainingMs is the time left now; frame i shows i seconds later. colors: bg, text, label hex.
export function renderCountdown(remainingMs, { width = 480, bg = '#1f2937', text: fg = '#ffffff', label = '#9ca3af', showDays = true, expiredText = 'OFFER ENDED', labels, maxFrames = 60 } = {}) {
  const palette = [hexRgb(bg) || [31, 41, 55], hexRgb(fg) || [255, 255, 255], hexRgb(label) || [156, 163, 175]];
  const live = remainingMs > 0;
  const count = live ? Math.max(1, Math.min(maxFrames, Math.floor(remainingMs / 1000) + 1)) : 1;
  const frames = [];
  for (let i = 0; i < count; i++) frames.push(drawFrame(live ? remainingMs - i * 1000 : 0, { width, showDays, expiredText, labels }));
  return encodeGif(frames, palette, { delay: 100 });
}
