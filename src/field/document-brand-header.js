// Shared document masthead for CRM invoices/estimates/credits and Field claim
// estimates. PDF-only: images are bounded PNG/JPEG data, never fetched.
import { rgb, StandardFonts } from '@cantoo/pdf-lib';
import { docLogo, NAVY } from '../crm/doc-brand-core.js';
import { embedPngSafe, SMALL_PNG_PIXELS } from '../util/png-guard.js';

const INK = rgb(0.09, 0.1, 0.12);
const MUTED = rgb(0.32, 0.36, 0.43);
export const headerText = v => String(v ?? '').replace(/\r/g, '').replace(/[^\x20-\x7E\xA0-\xFF\n–—‘’“”•…]/g, '?');

export function documentAccent(value) {
  const color = /^#[0-9a-f]{6}$/i.test(value || '') ? value : NAVY;
  return rgb(...[1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255));
}

export function fitDocumentText(font, value, size, width) {
  const s = headerText(value).replace(/\n/g, ' ');
  if (font.widthOfTextAtSize(s, size) <= width) return s;
  let n = s.length;
  while (n > 0 && font.widthOfTextAtSize(s.slice(0, n) + '…', size) > width) n--;
  return n ? s.slice(0, n) + '…' : '';
}

function wrapContact(font, value, size, width) {
  const out = [];
  for (const paragraph of headerText(value).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? line + ' ' + word : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      line = '';
      // A URL, email, or address can contain an unbroken token. Do not clip it.
      for (const char of word) {
        if (font.widthOfTextAtSize(line + char, size) > width && line) { out.push(line); line = ''; }
        line += char;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

async function embedLogo(doc, brand) {
  if (brand.logo_position === 'none') return null;
  const source = docLogo(brand.logo);
  if (!source) return null;
  const bytes = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64');
  try {
    return source.startsWith('data:image/png;')
      ? await embedPngSafe(doc, bytes, { maxPixels: SMALL_PNG_PIXELS })
      : await doc.embedJpg(bytes);
  } catch { return null; } // A damaged logo cannot suppress the company name.
}

export async function drawDocumentBrandHeader(ctx, page, { brand = {}, label, x, top, width, drawRule = false }) {
  const { doc, font, bold } = ctx;
  const serif = await doc.embedFont(StandardFonts.TimesRomanBold);
  const accent = documentAccent(brand.color);
  if (drawRule) page.drawRectangle({ x, y: top + 14, width, height: 4, color: accent });
  const img = await embedLogo(doc, brand);
  let nameX = x, logoBottom = top, titleTop = top;
  if (img) {
    const logo = img.scale(Math.min(48 / img.height, 105 / img.width, 1));
    const right = brand.logo_position === 'right';
    logoBottom = top - logo.height;
    page.drawImage(img, { x: right ? x + width - logo.width : x, y: logoBottom, ...logo });
    if (right) titleTop = logoBottom - 9;
    else nameX += logo.width + 12;
  }
  const left = width * 0.62 - (nameX - x);
  const labelWidth = width * 0.35;
  const heading = headerText(label || 'Document').replace(/\n/g, ' ').toUpperCase();
  let labelSize = 24;
  while (labelSize > 12 && serif.widthOfTextAtSize(heading, labelSize) > labelWidth) labelSize -= 1;
  const title = fitDocumentText(serif, heading, labelSize, labelWidth);
  page.drawText(title, { x: x + width - serif.widthOfTextAtSize(title, labelSize), y: titleTop - labelSize,
    size: labelSize, font: serif, color: INK });
  let y = top - 16;
  const name = headerText(brand.name).replace(/\n/g, ' ').toUpperCase();
  let size = 15;
  while (size > 10 && serif.widthOfTextAtSize(name, size) > left) size -= 0.5;
  if (name) page.drawText(fitDocumentText(serif, name, size, left), { x: nameX, y, size, font: serif, color: accent });
  const salesperson = brand.salesperson_name || brand.contact_name;
  const contactPhone = brand.contact_phone;
  const lines = [
    salesperson, contactPhone && contactPhone !== brand.phone ? `Sales contact: ${contactPhone}` : '',
    brand.contact_email || brand.email, brand.phone, brand.website, brand.address,
    brand.tax_id ? `${brand.labels?.tax_id || 'Tax ID'}: ${brand.tax_id}` : '',
  ];
  for (const value of lines.filter(Boolean)) {
    for (const line of wrapContact(font, value, 9, left)) {
      y -= 12;
      page.drawText(line, { x: nameX, y, size: 9, font: value === salesperson ? bold : font, color: MUTED });
    }
  }
  return { bottom: Math.min(y, logoBottom, titleTop - labelSize) - 22, accent };
}
