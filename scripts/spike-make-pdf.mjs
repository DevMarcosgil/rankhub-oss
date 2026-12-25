// Spike helper: writes a one-page 36x24 in (2592x1728 pt) PDF with lines, a rectangle and text. Usage: node scripts/spike-make-pdf.mjs [out.pdf]
import { writeFileSync } from 'node:fs';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';

const doc = await PDFDocument.create();
const page = doc.addPage([2592, 1728]);
const font = await doc.embedFont(StandardFonts.Helvetica);
page.drawRectangle({ x: 200, y: 200, width: 1200, height: 800, borderColor: rgb(0, 0, 0), borderWidth: 6, color: rgb(0.9, 0.95, 1) });
page.drawLine({ start: { x: 200, y: 200 }, end: { x: 2400, y: 1500 }, thickness: 8, color: rgb(0.8, 0.1, 0.1) });
page.drawLine({ start: { x: 200, y: 1500 }, end: { x: 2400, y: 300 }, thickness: 4, color: rgb(0, 0.4, 0.8) });
page.drawText('SHEET A-101  ROOF PLAN  1/8" = 1\'-0"', { x: 220, y: 1600, size: 72, font, color: rgb(0, 0, 0) });
page.drawText('Spike text 1234567890', { x: 300, y: 600, size: 48, font });
writeFileSync(process.argv[2] || 'spike.pdf', await doc.save());
