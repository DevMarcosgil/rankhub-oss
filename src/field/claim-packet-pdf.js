// The claim packet is an internal draft export, not a carrier submission or a Cotality import.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { embedPngSafe, SMALL_PNG_PIXELS } from '../util/png-guard.js';

const MB = 1024 * 1024;
export const CLAIM_PACKET_LIMITS = Object.freeze({ photos: 24, documents: 8, uploads: 4, fileBytes: 8 * MB, inputBytes: 24 * MB, pages: 24, outputBytes: 32 * MB });
export function packetError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, claimPacket: true });
}
export function selectedIds(input, cap) {
  const list = input == null ? [] : [].concat(input);
  if (list.length > cap) throw packetError(`Select at most ${cap} items in this section.`);
  return [...new Set(list.map(value => {
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw packetError('Invalid file selection.');
    return Number(value);
  }))];
}

const W = 612, H = 792, M = 48;
const ink = rgb(.10, .14, .19), secondary = rgb(.28, .34, .40), brass = rgb(.47, .32, .15), divider = rgb(.82, .83, .82), paper = rgb(.975, .973, .965);
const ansi = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').trim()
  .replace(/[^\x20-\x7e\xa0-\xff‘’“”–—]/gu, '?');
const day = value => {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value instanceof Date ? value.toISOString() : String(value ?? ''));
  return match?.[1] || '';
};
function linesOf(value, font, size, width, max) {
  let rest = ansi(value), lines = [];
  while (rest && lines.length < max) {
    const chars = [...rest]; let count = chars.length;
    while (count > 1 && font.widthOfTextAtSize(chars.slice(0, count).join(''), size) > width) count--;
    if (count < chars.length) {
      const space = chars.slice(0, count + 1).join('').lastIndexOf(' ');
      if (space > 0) count = space;
    }
    let line = chars.slice(0, count).join('');
    rest = chars.slice(count).join('').trim();
    if (lines.length + 1 === max && rest) {
      while (line && font.widthOfTextAtSize(line + '...', size) > width) line = line.slice(0, -1);
      line += '...';
    }
    lines.push(line);
  }
  return lines;
}
const nameOf = file => ansi(file.name).slice(0, 180) || 'Supporting document.pdf';
function imageAt(page, image, x, y, width, height, allowUpscale = true) {
  const scale = Math.min(width / image.width, height / image.height, allowUpscale ? Infinity : 1);
  const w = image.width * scale, h = image.height * scale;
  page.drawImage(image, { x: x + (width - w) / 2, y: y + (height - h) / 2, width: w, height: h });
}
async function logoOf(doc, src) {
  if (typeof src !== 'string' || src.length > 1_400_000) return null;
  const m = /^data:image\/(png|jpeg);base64,([a-z0-9+/]+=*)$/i.exec(src);
  if (!m) return null;
  const bytes = Buffer.from(m[2], 'base64');
  try { return m[1] === 'png' ? await embedPngSafe(doc, bytes, { maxPixels: SMALL_PNG_PIXELS }) : await doc.embedJpg(bytes); }
  catch { return null; }
}

export async function claimPacketPdf({ estimatePdf, brand = {}, job = {}, estimate = {}, insurance = {}, photos = [], documents = [], countPages, raster, at = new Date() }) {
  const limits = CLAIM_PACKET_LIMITS;
  if (photos.length > limits.photos || documents.length > limits.documents) throw packetError('Too many items in this packet.', 413);
  let total = 0, pages = 0; const sources = [];
  for (const file of documents) {
    const name = nameOf(file);
    if (!file.bytes?.length || file.bytes.length > limits.fileBytes || (total += file.bytes.length) > limits.inputBytes) throw packetError(`"${name}" is unavailable or exceeds the packet file limits.`, 413);
    let pageCount;
    try {
      if (Buffer.from(file.bytes.subarray(0, 5)).toString() !== '%PDF-') throw Error();
      pageCount = await countPages(file.bytes);
    } catch { throw packetError(`"${name}" is not a readable PDF. Remove it or upload an unlocked PDF.`); }
    pages += pageCount;
    if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pages > limits.pages) throw packetError(`"${name}" exceeds the ${limits.pages}-page limit for supporting documents.`, 413);
    sources.push({ ...file, name, pageCount });
  }
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('Insurance claim packet'); doc.setProducer('RankHub Field');
  doc.setCreationDate(at); doc.setModificationDate(at);
  const normal = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const logo = await logoOf(doc, brand.logo);
  const text = (page, value, x, y, { size = 11, font = normal, color = ink, width = W - 2 * M, max = 1, leading = size + 4 } = {}) => {
    const lines = linesOf(value, font, size, width, max);
    lines.forEach((line, i) => page.drawText(line, { x, y: y - i * leading, size, font, color }));
    return y - lines.length * leading;
  };
  const rule = (page, y, color = divider) => page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: .75, color });
  const packetPages = [];
  const section = (label, heading) => {
    const p = doc.addPage([W, H]); packetPages.push(p);
    text(p, label, M, 746, { size: 9, font: bold, color: brass });
    text(p, heading, M, 708, { size: 28, font: serif });
    rule(p, 687);
    return p;
  };
  const cover = doc.addPage([W, H]); packetPages.push(cover);
  cover.drawRectangle({ x: 0, y: 528, width: W, height: 264, color: paper });
  if (logo) imageAt(cover, logo, M, 700, 124, 55, false);
  text(cover, brand.name || 'Insurance documentation', logo ? M + 146 : M, 738, { size: 16, font: bold, max: 2, width: logo ? 365 : 516 });
  let y = text(cover, brand.address, logo ? M + 146 : M, 697, { size: 10, color: secondary, max: 2, width: logo ? 365 : 516 });
  text(cover, [brand.salesperson_name || brand.contact_name, brand.contact_phone || brand.phone, brand.contact_email || brand.email].filter(Boolean).join('  |  '), logo ? M + 146 : M, y - 4, { size: 10, color: secondary, max: 2, width: logo ? 365 : 516 });
  text(cover, 'PROPERTY RESTORATION  /  CLAIM DOCUMENTATION', M, 616, { size: 9, font: bold, color: brass });
  text(cover, 'Insurance claim packet', M, 571, { size: 39, font: serif });
  y = 484;
  for (const [label, value] of [
    ['PROPERTY', job.address], ['JOB / CUSTOMER', [job.job_code, job.customer_name].filter(Boolean).join('  |  ')],
    ['ESTIMATE', [estimate.name, estimate.revision != null ? `Revision ${estimate.revision}` : ''].filter(Boolean).join('  |  ')],
    ['CARRIER / CLAIM', [insurance?.carrier, insurance?.claim_number].filter(Boolean).join('  |  ')],
    ['DATE OF LOSS', day(insurance?.date_of_loss)], ['PREPARED', day(at)],
  ]) {
    if (!value) continue;
    text(cover, label, M, y, { size: 9, font: bold, color: secondary });
    y = text(cover, value, 173, y, { max: 2, width: W - M - 173 }) - 18;
  }
  rule(cover, y + 6);
  text(cover, 'IN THIS PACKET', M, y - 14, { size: 9, font: bold, color: brass });
  text(cover, ['Itemized estimate', photos.length ? `${photos.length} selected photos` : '', sources.length ? `${sources.length} supporting PDF${sources.length === 1 ? '' : 's'} (${pages} page${pages === 1 ? '' : 's'})` : ''].filter(Boolean).join('  |  '), M, y - 38, { max: 2 });
  text(cover, 'Prepared for review. Supporting PDFs are reproduced as visual copies; keep signed originals separately.', M, 67, { size: 9, color: secondary, max: 2 });

  // The estimate is produced by RankHub, not an uploaded PDF. Preserve its vector text and layout.
  const source = await PDFDocument.load(estimatePdf, { updateMetadata: false });
  for (const page of await doc.copyPages(source, source.getPageIndices())) doc.addPage(page);

  for (let i = 0; i < photos.length; i += 2) {
    const p = section('PHOTO EVIDENCE', 'Job photographs');
    for (const [offset, photo] of photos.slice(i, i + 2).entries()) {
      const top = 657 - offset * 303;
      let image;
      try { image = await doc.embedJpg(photo.jpeg); }
      catch { throw packetError(`Selected photo ${i + offset + 1} could not be rendered. Remove it or replace it.`); }
      p.drawRectangle({ x: M, y: top - 225, width: W - 2 * M, height: 225, color: paper });
      imageAt(p, image, M, top - 225, W - 2 * M, 225);
      text(p, [`PHOTO ${i + offset + 1}`, photo.stage, day(photo.taken_at)].filter(Boolean).join('  |  '), M, top - 245, { size: 9, font: bold, color: brass });
      text(p, photo.caption, M, top - 264, { size: 10, max: 2 });
    }
  }
  let rasterBytes = 0;
  for (const [i, file] of sources.entries()) for (let j = 0; j < file.pageCount; j++) {
    const p = section(`DOCUMENT ${i + 1}   /   SOURCE PAGE ${j + 1} OF ${file.pageCount}`, 'Supporting document');
    text(p, file.name, M, 664, { size: 10, max: 2, color: secondary });
    let bitmap;
    try { bitmap = (await raster(file.bytes, j)).jpeg; }
    catch { throw packetError(`"${file.name}", page ${j + 1}, could not be rendered. No packet was produced.`); }
    if (!bitmap?.length || (rasterBytes += bitmap.length) > limits.outputBytes) throw packetError('This packet is too large. Select fewer document pages.', 413);
    const jpeg = await doc.embedJpg(bitmap);
    imageAt(p, jpeg, M, 53, W - 2 * M, 580);
  }
  const allPages = doc.getPages();
  const numbers = new Map(allPages.map((page, index) => [page, index + 1]));
  for (const p of packetPages) {
    rule(p, 39);
    text(p, 'CLAIM PACKET  /  ' + (job.job_code || 'FIELD'), M, 24, { size: 8, color: secondary });
    text(p, `${numbers.get(p)} / ${allPages.length}`, W - 93, 24, { size: 8, color: secondary, width: 45 });
  }
  const bytes = Buffer.from(await doc.save());
  if (bytes.length > limits.outputBytes) throw packetError('This packet is too large. Select fewer items.', 413);
  return bytes;
}
