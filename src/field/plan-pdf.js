// src/field/plan-pdf.js - reads page geometry and Bluebeam /VP measurement viewports from a plan PDF (pure: bytes in, data out).
import { PDFDocument, PDFName, PDFDict, PDFArray } from '@cantoo/pdf-lib';
import { parseRatio, ratioText } from './plan-scale.js';

const FT_PER_UNIT = { ft: 1, feet: 1, foot: 1, in: 1 / 12, inch: 1 / 12, inches: 1 / 12, m: 3.28084, meter: 3.28084, meters: 3.28084, cm: 0.0328084, mm: 0.00328084 };

const key = (s) => PDFName.of(s);
const text = (o) => (o && typeof o.decodeText === 'function' ? o.decodeText() : null);
const num = (o) => (o && typeof o.asNumber === 'function' ? o.asNumber() : null);

function toPdfBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes || []);
  // The spec allows junk before the header within the first 1024 bytes.
  const head = Buffer.from(buf.subarray(0, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) throw new Error('not a PDF');
  return buf;
}

async function loadDoc(bytes) {
  const buf = toPdfBytes(bytes);
  try {
    return await PDFDocument.load(buf, { updateMetadata: false });
  } catch (err) {
    throw new Error(`not a PDF (or unreadable): ${err.message}`);
  }
}

// Feet per PDF point from a /Measure dictionary, or null when the /X number format is missing or unusable.
function measureFactor(measure) {
  const x = measure.lookup(key('X'));
  const first = x instanceof PDFArray ? x.lookup(0) : null;
  if (!(first instanceof PDFDict)) return null;
  const c = num(first.lookup(key('C')));
  const unit = String(text(first.lookup(key('U'))) || '').trim().toLowerCase();
  const perUnit = FT_PER_UNIT[unit];
  if (!(c > 0) || !perUnit) return null;
  return c * perUnit;
}

function readViewport(vp, index) {
  if (!(vp instanceof PDFDict)) return null;
  const measure = vp.lookup(key('Measure'));
  if (!(measure instanceof PDFDict)) return null;
  const ftPerPt = measureFactor(measure);
  if (ftPerPt === null) return null;
  const bboxArr = vp.lookup(key('BBox'));
  const bbox = [];
  if (bboxArr instanceof PDFArray) for (let i = 0; i < bboxArr.size(); i++) bbox.push(num(bboxArr.lookup(i)));
  // ft_per_pt is always the /X factor (spec 5.4: when the /R text disagrees by more than 1 % the factor wins). The /R
  // text is only the label: kept when it parses as a scale, otherwise rebuilt from the factor.
  let ratio_text = ratioText(ftPerPt);
  const rText = text(measure.lookup(key('R')));
  if (rText) {
    try {
      parseRatio(rText);
      ratio_text = rText.trim();
    } catch {
      // unparseable display text: keep the label from the factor
    }
  }
  return {
    id: text(vp.lookup(key('NM'))) || `vp${index}`,
    name: text(vp.lookup(key('Name'))) || 'Untitled',
    bbox_pt: bbox,
    ratio_text,
    ft_per_pt: ftPerPt,
  };
}

export async function readPdfPages(bytes) {
  const doc = await loadDoc(bytes);
  return doc.getPages().map((page, i) => {
    const size = page.getSize();
    const cb = page.getCropBox();
    const vpArr = page.node.lookup(key('VP'));
    const viewports = [];
    if (vpArr instanceof PDFArray) {
      for (let j = 0; j < vpArr.size(); j++) {
        const v = readViewport(vpArr.lookup(j), j);
        if (v) viewports.push(v);
      }
    }
    return {
      page_no: i + 1,
      width_pt: size.width,
      height_pt: size.height,
      rotation: page.getRotation().angle,
      crop_box: [cb.x, cb.y, cb.x + cb.width, cb.y + cb.height],
      viewports,
    };
  });
}

export async function pageCount(bytes) {
  return (await loadDoc(bytes)).getPageCount();
}
