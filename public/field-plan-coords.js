// public/field-plan-coords.js - raster pixel <-> PDF point mapping for plan takeoff. No DOM, no Node imports: the editor, the raster
// job and the Node tests import this same file.
//
// Markup points are PDF user space, UNROTATED, relative to the CropBox lower-left corner (pt [0,0] = [crop_box[0], crop_box[1]], y up).
// The raster is the page rendered WITH /Rotate applied (as a viewer shows it): origin top-left, y down, raster_px_per_pt pixels per pt.
// Rotation r is the PDF /Rotate value: the page is displayed rotated r degrees clockwise. With W,H = crop width/height in pt, s = px/pt:
//   r=0   px = [x*s,       (H-y)*s]      pt = [px/s,       H - py/s]
//   r=90  px = [y*s,       x*s]          pt = [py/s,       px/s]
//   r=180 px = [(W-x)*s,   y*s]          pt = [W - px/s,   py/s]
//   r=270 px = [(H-y)*s,   (W-x)*s]      pt = [W - py/s,   H - px/s]
// Only crop_box sets the extent. page.width_pt / height_pt (MediaBox) are ignored here. Transforms use the unrounded crop size so
// ptToPx and pxToPt are exact inverses; raster_w / raster_h are the rounded canvas size (rasterSize) and are not needed by the maths.

export function normalizeRotation(r) {
  const n = ((Math.round(Number(r) || 0) % 360) + 360) % 360;
  return n - (n % 90); // snap any stray value down to a quarter turn
}

function cropSize(page) {
  const b = page.crop_box;
  return { W: b[2] - b[0], H: b[3] - b[1] };
}

// Pixel size of the rotated raster. Math.round, same as the raster job.
export function rasterSize(page, pxPerPt) {
  const { W, H } = cropSize(page);
  const rot = normalizeRotation(page.rotation);
  const w = Math.round(W * pxPerPt);
  const h = Math.round(H * pxPerPt);
  return rot === 90 || rot === 270 ? { w: h, h: w } : { w, h };
}

// Unrotated pt (CropBox-relative, y up) -> raster px (rotated, y down). Floats, no rounding.
export function ptToPx(pt, page) {
  const { W, H } = cropSize(page);
  const s = page.raster_px_per_pt;
  const [x, y] = pt;
  switch (normalizeRotation(page.rotation)) {
    case 90: return [y * s, x * s];
    case 180: return [(W - x) * s, y * s];
    case 270: return [(H - y) * s, (W - x) * s];
    default: return [x * s, (H - y) * s];
  }
}

// Exact inverse of ptToPx.
export function pxToPt(px, page) {
  const { W, H } = cropSize(page);
  const s = page.raster_px_per_pt;
  const [u, v] = px;
  switch (normalizeRotation(page.rotation)) {
    case 90: return [v / s, u / s];
    case 180: return [W - u / s, v / s];
    case 270: return [W - v / s, H - u / s];
    default: return [u / s, H - v / s];
  }
}
