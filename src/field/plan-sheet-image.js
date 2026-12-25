// src/field/plan-sheet-image.js - a sheet (or a crop of it) as a JPEG for an AI app (GET /api/v1/field/plan/pages/:id/image).
// The stored raster (src/field/plan-raster.js) is the page with /Rotate applied, clipped to the CropBox, raster_px_per_pt pixels per point.
// A region is given in PDF points on the sheet AS DISPLAYED (rotation applied): origin top-left, x right, y down (see regionToPixels).
// It is clamped to the sheet and mapped to a pixel rectangle of the raster,
// cut out and scaled so the long edge is at most max_edge (never enlarged: a crop cannot show detail the raster does not hold).
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { normalizeRotation, rasterSize } from '../../public/field-plan-coords.js';

export const DEFAULT_MAX_EDGE = 1568;
export const MAX_MAX_EDGE = 4000;
export const MIN_MAX_EDGE = 64;

export class SheetImageError extends Error {
  constructor(code, message) { super(message); this.code = code; this.statusCode = 400; }
}

// "x0,y0,x1,y1" (or an array of four) -> [x0,y0,x1,y1] numbers, or throws SheetImageError(bad_region).
export function parseRegion(v) {
  if (v === undefined || v === null || v === '') return null;
  const parts = Array.isArray(v) ? v : String(v).split(',');
  const nums = parts.map((p) => (p === null || typeof p === 'boolean' || typeof p === 'object' || (typeof p === 'string' && p.trim() === '') ? NaN : Number(p)));
  if (nums.length !== 4 || !nums.every(Number.isFinite)) throw new SheetImageError('bad_region', 'region must be four numbers x0,y0,x1,y1 in PDF points on the sheet as shown (origin top-left, y down).');
  const [x0, y0, x1, y1] = nums;
  if (!(x1 > x0) || !(y1 > y0)) throw new SheetImageError('bad_region', 'region needs x1 > x0 and y1 > y0.');
  return nums;
}

export function parseMaxEdge(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_MAX_EDGE;
  const n = Number(v);
  if (!Number.isInteger(n) || n < MIN_MAX_EDGE || n > MAX_MAX_EDGE) throw new SheetImageError('bad_max_edge', `max_edge must be a whole number from ${MIN_MAX_EDGE} to ${MAX_MAX_EDGE}.`);
  return n;
}

// Pixel rectangle of a clamped point region on the raster. page = { crop_box, rotation, raster_px_per_pt }.
// The region is in the sheet AS DISPLAYED (the raster with /Rotate applied): origin top-left, x right, y down, PDF points (72 per inch),
// so region * raster_px_per_pt is a pixel position in the stored image whatever the rotation, and sheet_size_pt (width, height as shown)
// is the extent. This is not the unrotated markup space of public/field-plan-coords.js; a model that is looking at the picture needs
// the picture's own axes. rasterSize still decides the pixel size, so rotation and CropBox are honoured.
export function regionToPixels(page, region) {
  const [cx0, cy0, cx1, cy1] = page.crop_box.map(Number);
  const rot = normalizeRotation(page.rotation);
  const sideways = rot === 90 || rot === 270;
  const Wd = sideways ? cy1 - cy0 : cx1 - cx0, Hd = sideways ? cx1 - cx0 : cy1 - cy0;
  const s = page.raster_px_per_pt;
  const full = rasterSize(page, s);
  const sheet_size_pt = [round3(Wd), round3(Hd)];
  if (!region) return { region_pt: [0, 0, round3(Wd), round3(Hd)], sheet_size_pt, rect: { x: 0, y: 0, w: full.w, h: full.h }, full };
  const c = [Math.max(0, region[0]), Math.max(0, region[1]), Math.min(Wd, region[2]), Math.min(Hd, region[3])];
  if (!(c[2] > c[0]) || !(c[3] > c[1])) throw new SheetImageError('empty_region', `region is outside this sheet (as displayed it is ${round3(Wd)} x ${round3(Hd)} points).`);
  const x = Math.max(0, Math.floor(c[0] * s)), y = Math.max(0, Math.floor(c[1] * s));
  const x2 = Math.min(full.w, Math.ceil(c[2] * s)), y2 = Math.min(full.h, Math.ceil(c[3] * s));
  if (x2 - x < 1 || y2 - y < 1) throw new SheetImageError('empty_region', 'region is smaller than one pixel of the stored sheet image.');
  return { region_pt: c.map(round3), sheet_size_pt, rect: { x, y, w: x2 - x, h: y2 - y }, full };
}
const round3 = (n) => Math.round(n * 1000) / 1000;

// bytes = the stored raster JPEG. -> { jpeg, width, height, region_pt, source_px }
export async function cutSheet(bytes, page, { region = null, maxEdge = DEFAULT_MAX_EDGE, quality = 85 } = {}) {
  const { region_pt, sheet_size_pt, rect } = regionToPixels(page, region);
  const img = await loadImage(bytes);
  // The stored file is the truth about its own size; the rectangle came from the page row, so stay inside the file if they disagree by a pixel.
  const sx = Math.min(rect.x, Math.max(0, img.width - 1)), sy = Math.min(rect.y, Math.max(0, img.height - 1));
  const sw = Math.max(1, Math.min(rect.w, img.width - sx)), sh = Math.max(1, Math.min(rect.h, img.height - sy));
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  return { jpeg: await canvas.encode('jpeg', quality), width: dw, height: dh, region_pt, sheet_size_pt, source_px: { x: sx, y: sy, w: sw, h: sh } };
}
