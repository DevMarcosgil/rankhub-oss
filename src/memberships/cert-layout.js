// src/memberships/cert-layout.js - the positioned layout of a certificate design (GHL parity W8.1 D-A4-112, Batch P).
// Pure: text in, a checked layout out (or a plain error). The layout is JSON on mem_cert_templates.layout_json:
//   { boxes: [{ key, text, x, y, size, align, bold, color }], logo_url, background_url, badge_shape }
// Coordinates are PDF points on the 792 x 612 landscape page, origin at the bottom left (the pdf-lib rule), so what the
// drag editor shows is what the PDF draws. A box's text may use the certificate words {{heading}} {{member}} {{course}}
// {{title}} {{date}} {{code}} {{signer_name}} {{signer_title}}; anything else is left as typed. A design with no layout
// keeps the fixed layout in cert-pdf.js - this file is only read with CRM_MEMBERSHIP_CERT_LAYOUT on.
import { bad, clip, httpsUrl, colorOf } from './util.js';

export const PAGE_W = 792; export const PAGE_H = 612;
export const LAYOUT_TOKENS = ['heading', 'member', 'course', 'title', 'date', 'code', 'signer_name', 'signer_title'];
export const FRAMES = ['double', 'single', 'none'];
export const BADGE_SHAPES = ['circle', 'shield', 'none'];
const ALIGNS = ['left', 'center', 'right'];
const num = (v, label, min, max) => { const n = Number(v); if (!Number.isFinite(n) || n < min || n > max) bad(`${label} must be a number from ${min} to ${max}`); return Math.round(n * 10) / 10; };

export function parseLayout(raw) {
  if (raw == null || raw === '') return null;
  let doc = raw;
  if (typeof raw === 'string') { try { doc = JSON.parse(raw); } catch { bad('The layout is not valid JSON'); } }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) bad('The layout must be an object with boxes');
  const boxesIn = Array.isArray(doc.boxes) ? doc.boxes : [];
  if (boxesIn.length > 12) bad('A layout takes up to 12 text boxes');
  const keys = new Set();
  const boxes = boxesIn.map((b, i) => {
    if (!b || typeof b !== 'object') bad(`Box ${i + 1} is not valid`);
    const key = String(b.key || `box${i + 1}`).slice(0, 30);
    if (!/^[a-z][a-z0-9_]{0,29}$/.test(key) || keys.has(key)) bad(`Box ${i + 1} needs its own short identifier`);
    keys.add(key);
    return {
      key,
      text: clip(b.text, 300, `Box ${i + 1} text`, { min: 1 }),
      x: num(b.x ?? PAGE_W / 2, `Box ${i + 1} across`, 0, PAGE_W),
      y: num(b.y ?? PAGE_H / 2, `Box ${i + 1} up`, 0, PAGE_H),
      size: num(b.size ?? 16, `Box ${i + 1} size`, 8, 72),
      align: ALIGNS.includes(b.align) ? b.align : 'center',
      bold: b.bold === true || b.bold === 1 || b.bold === '1',
      color: b.color == null || b.color === '' || b.color === 'accent' ? 'accent' : colorOf(b.color),
    };
  });
  return {
    boxes,
    logo_url: doc.logo_url ? httpsUrl(doc.logo_url, 'Logo link') : null,
    background_url: doc.background_url ? httpsUrl(doc.background_url, 'Background image link') : null,
    badge_shape: BADGE_SHAPES.includes(doc.badge_shape) ? doc.badge_shape : 'none',
  };
}
export const layoutJson = (layout) => (layout ? JSON.stringify(layout) : null);
// Fills a box's words from the certificate text certificateText() built. Unknown {{words}} stay as typed.
export const fillBox = (text, t) => String(text ?? '').replace(/\{\{\s*([a-z_]{1,20})\s*\}\}/g, (m, k) => (LAYOUT_TOKENS.includes(k) ? String(t[k] ?? '') : m));
export const frameOf = (v) => (FRAMES.includes(v) ? v : null);
