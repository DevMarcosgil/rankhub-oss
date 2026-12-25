// A one-page PDF of an Instant Estimator submission. Free. The lead row must already exist.
// Money on the page is only the cents already stored from prices the owner typed. No payment page.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { CRAFT_WARRANTY, GAF_CERTIFIED, WARRANTY_LINE, WARRANTY_PERIOD } from './estimator.js';

const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/\n/g, ' ').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

export async function estimatorPdf({ business, name, address, priceText, measured, notice, crrWarranty = false, buildings = null }) {
  const doc = await PDFDocument.create();
  doc.setTitle('Roof estimate');
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.11, 0.1, 0.09);
  const muted = rgb(0.33, 0.32, 0.3);
  let y = 740;
  const line = (text, size, face, color = ink) => {
    page.drawText(clean(text).slice(0, 110), { x: 54, y, size, font: face, color });
    y -= size + 8;
  };
  line(business || 'Roof estimate', 18, bold);
  line('This is a range to get started. It is not a bid and it is not a measurement report.', 11, font, muted);
  y -= 8;
  if (name) line(name, 12, font);
  if (address) line(address, 12, font);
  if (measured) line(`Roof area from the measure: ${measured.sqft} sq ft (${measured.squares} squares).`, 12, font);
  if (buildings?.length) {
    line('Estimated roof areas from supplied dimensions', 12, bold);
    for (const b of buildings) line(b.name + ' - ' + b.label + ' - ' + (b.sqft ? b.sqft + ' sq ft' : 'pending'), 10, font);
  }
  if (priceText) line(priceText, 14, bold);
  else line('We will contact you with your estimate.', 12, font);
  y -= 8;
  if (notice) line(notice, 11, font);
  y -= 8;
  if (crrWarranty) {
    line('Acme Roofing', 12, bold);
    line(GAF_CERTIFIED, 11, font);
    line(CRAFT_WARRANTY, 11, font);
    y -= 6;
    line('GAF, the manufacturer', 12, bold);
    line(WARRANTY_LINE, 11, font);
    line(WARRANTY_PERIOD, 11, font);
    line('Separate from the craftsmanship warranty. This estimate does not register the manufacturer warranty.', 11, font, muted);
    line('Insured', 11, font);
    line('(555) 010-0100', 11, font);
  }
  return Buffer.from(await doc.save());
}
