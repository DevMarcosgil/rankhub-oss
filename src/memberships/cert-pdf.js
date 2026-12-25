// src/memberships/cert-pdf.js - a one-page landscape certificate (or badge card) as a PDF, from the words certificateText() builds.
// Drawn with @cantoo/pdf-lib like the invoice PDF. Standard fonts only, so any character outside WinAnsi becomes '?' instead of throwing.
// Deterministic: the creation date is the credential's issue date, so the same credential gives the same bytes.
//
// Batch P (D-A4-112 + D-A2-108, flag CRM_MEMBERSHIP_CERT_LAYOUT): a design may carry a positioned layout (cert-layout.js).
// With one, the boxes are drawn where the layout puts them, with its logo and background image; the frame style and a
// signature image apply to both layouts. Image bytes are fetched by the caller and handed in as `images` - this file never
// touches the network, and a missing image is skipped, never an error. A PNG the guard refuses is skipped the same way.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { embedPngSafe } from '../util/png-guard.js';
import { fillBox, PAGE_W, PAGE_H } from './cert-layout.js';

const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/\n/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
const hex = (h) => { const m = /^#([0-9a-f]{6})$/i.exec(String(h)); const n = m ? parseInt(m[1], 16) : 0x1f3a5f; return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };
function wrap(font, text, size, maxW) {
  const words = clean(text).split(/\s+/).filter(Boolean); const lines = []; let line = '';
  for (const w of words) { const t = line ? `${line} ${w}` : w; if (font.widthOfTextAtSize(t, size) <= maxW) line = t; else { if (line) lines.push(line); line = w; } }
  if (line) lines.push(line);
  return lines;
}
async function embed(doc, img) {
  if (!img?.bytes?.length) return null;
  try { return img.kind === 'png' ? await embedPngSafe(doc, img.bytes) : await doc.embedJpg(img.bytes); } catch { return null; }
}
function frame(page, style, accent) {
  if (style === 'none') return;
  page.drawRectangle({ x: 28, y: 28, width: 736, height: 556, borderColor: accent, borderWidth: 5 });
  if (style !== 'single') page.drawRectangle({ x: 38, y: 38, width: 716, height: 536, borderColor: accent, borderWidth: 1 });
}

export async function certificatePdf(t, images = {}) {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(`${t.date}T00:00:00Z`)); doc.setModificationDate(new Date(`${t.date}T00:00:00Z`));
  doc.setTitle(clean(`${t.heading}: ${t.member}`).slice(0, 120));
  const page = doc.addPage([PAGE_W, PAGE_H]);
  const serif = await doc.embedFont(StandardFonts.TimesRoman); const bold = await doc.embedFont(StandardFonts.TimesRomanBold); const sans = await doc.embedFont(StandardFonts.Helvetica);
  const accent = hex(t.accent); const ink = rgb(0.1, 0.11, 0.13); const muted = rgb(0.42, 0.45, 0.52);
  const signature = await embed(doc, images.signature);
  const drawSignature = () => { if (signature) { const w = 170; const h = Math.min(44, (signature.height / signature.width) * w || 30); page.drawImage(signature, { x: 115, y: 134, width: w, height: h }); } };

  // ---- the positioned layout (D-A4-112) ----
  if (t.layout) {
    const bg = await embed(doc, images.background);
    if (bg) page.drawImage(bg, { x: 0, y: 0, width: PAGE_W, height: PAGE_H });
    frame(page, t.frame || 'single', accent);
    const logo = await embed(doc, images.logo);
    if (logo) { const w = 150; const h = Math.min(64, (logo.height / logo.width) * w || 40); page.drawImage(logo, { x: (PAGE_W - w) / 2, y: PAGE_H - 92, width: w, height: h }); }
    if (t.layout.badge_shape === 'circle') page.drawCircle({ x: PAGE_W / 2, y: 498, size: 52, borderColor: accent, borderWidth: 2.5 });
    if (t.layout.badge_shape === 'shield') page.drawSvgPath('M396 552 L448 532 L448 486 C448 452 424 432 396 420 C368 432 344 452 344 486 L344 532 Z', { x: 0, y: 0, borderColor: accent, borderWidth: 2.5 });
    for (const b of t.layout.boxes) {
      const font = b.bold ? bold : serif;
      const color = b.color === 'accent' ? accent : hex(b.color);
      const maxW = b.align === 'center' ? 700 : b.align === 'left' ? PAGE_W - b.x - 48 : b.x - 48;
      let y = b.y;
      for (const line of wrap(font, fillBox(b.text, t), b.size, Math.max(80, maxW)).slice(0, 6)) {
        const w = font.widthOfTextAtSize(line, b.size);
        const x = b.align === 'center' ? b.x - w / 2 : b.align === 'right' ? b.x - w : b.x;
        page.drawText(line, { x: Math.max(24, Math.min(x, PAGE_W - 24 - w)), y, size: b.size, font, color });
        y -= b.size * 1.35;
      }
    }
    drawSignature();
    page.drawText(clean(`Code ${t.code}`), { x: 520, y: 96, size: 11, font: sans, color: muted });
    return Buffer.from(await doc.save());
  }

  // ---- the fixed layout (unchanged, plus the Batch P frame and signature when a design carries them) ----
  frame(page, t.frame || 'double', accent);
  const center = (text, y, font, size, color) => { const w = font.widthOfTextAtSize(text, size); page.drawText(text, { x: (792 - w) / 2, y, size, font, color }); };
  center(clean(t.heading).toUpperCase(), 470, bold, 30, accent);
  center('Presented to', 420, serif, 16, muted);
  let size = 40; const name = clean(t.member);
  while (size > 18 && bold.widthOfTextAtSize(name, size) > 620) size -= 2;
  center(name, 365, bold, size, ink);
  page.drawLine({ start: { x: 216, y: 352 }, end: { x: 576, y: 352 }, thickness: 1, color: accent });
  let y = 312;
  for (const line of wrap(serif, t.body, 17, 560).slice(0, 5)) { center(line, y, serif, 17, ink); y -= 26; }
  drawSignature();
  if (t.signer_name) {
    page.drawLine({ start: { x: 120, y: 130 }, end: { x: 320, y: 130 }, thickness: 0.8, color: ink });
    page.drawText(clean(t.signer_name), { x: 120, y: 112, size: 13, font: bold, color: ink });
    if (t.signer_title) page.drawText(clean(t.signer_title), { x: 120, y: 96, size: 11, font: serif, color: muted });
  }
  page.drawText(clean(`Issued ${t.date}`), { x: 520, y: 112, size: 12, font: serif, color: ink });
  page.drawText(clean(`Code ${t.code}`), { x: 520, y: 96, size: 11, font: sans, color: muted });
  return Buffer.from(await doc.save());
}
