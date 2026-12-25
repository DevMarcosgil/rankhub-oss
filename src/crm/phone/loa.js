// GHL-773 (GHL parity W9.3, Batch T): letter of authorization PDF for a port-in. The port record exists
// (src/crm/phone/w25.js over crm_port_requests) and the owner signs by typing their name, but the carrier still
// wants the signed letter as a document. This builds it from the stored record: the number, the current carrier,
// the account name and service address, and the authorized name over a signature line. The sealed account number
// and PIN are NEVER printed on the letter. Submitting the port through the carrier API stays out (as before).
// Behind CRM_PORT_LOA_PDF.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { one } from '../../db.js';
import { fail } from '../store.js';
import { config } from '../../config.js';
import { clean, wrap } from '../../engines/audit-pdf.js';

export const loaOn = () => config.crm?.portLoaPdf === true;
const need = () => { if (!loaOn()) fail(404, 'Not available on this server.', 'not_found'); };

/** Pure: the letter for one port record. Returns a PDF Buffer. */
export async function loaPdf(port, { business = '' } = {}) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setProducer('RankHub'); pdf.setCreator('RankHub'); pdf.setTitle(clean(`Letter of Authorization - ${port.e164 || ''}`));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const page = pdf.addPage([612, 792]);
  const ink = rgb(0.12, 0.13, 0.15); const muted = rgb(0.42, 0.45, 0.5); const line = rgb(0.6, 0.62, 0.65);
  let y = 792 - 56;
  const text = (t, { size = 11, f = font, color = ink, after = 6 } = {}) => { for (const l of wrap(f, t, size, 612 - 112)) { page.drawText(l, { x: 56, y: y - size, size, font: f, color }); y -= size * 1.4; } y -= after; };
  if (business) text(business, { size: 13, f: bold, after: 2 });
  text('Letter of Authorization — Telephone Number Port-In', { size: 16, f: bold, after: 12 });
  text(`I, ${port.loa_name || 'the undersigned'}, authorize the transfer of the telephone number below from its current carrier to our new service provider, and authorize the current carrier to release the number for that purpose.`, { after: 12 });
  const row = (label, value) => { text(`${label}: ${value || '-'}`, { size: 11, after: 2 }); };
  row('Number to move', port.e164);
  row('Current carrier', port.current_carrier);
  row('Name on the account', port.account_name);
  row('Service address on the account', port.service_address);
  if (port.target_date) row('Requested move date', String(port.target_date).slice(0, 10));
  y -= 18;
  text('Authorized signature:', { size: 11, color: muted, after: 26 });
  page.drawLine({ start: { x: 56, y }, end: { x: 340, y }, thickness: 0.8, color: line });
  if (port.loa_name) { page.drawText(clean(port.loa_name), { x: 56, y: y + 5, size: 13, font: bold, color: ink }); }
  y -= 16;
  text(port.loa_signed_at ? `Signed in RankHub on ${String(port.loa_signed_at).slice(0, 10)} (name typed as the signature).` : 'Sign above and date below.', { size: 9.5, color: muted, after: 20 });
  page.drawLine({ start: { x: 56, y }, end: { x: 240, y }, thickness: 0.8, color: line });
  y -= 14;
  text('Date', { size: 9.5, color: muted });
  return Buffer.from(await pdf.save());
}

/** The letter for a stored port of this project. */
export async function loaForPort(scope, portId) {
  need();
  const port = await one('SELECT id, e164, current_carrier, account_name, service_address, target_date, loa_name, loa_signed_at, status FROM crm_port_requests WHERE id=? AND workspace_id=? AND project_id=?', [Number(portId), scope.workspaceId, scope.projectId]);
  if (!port) fail(404, 'Port not found');
  const project = await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const pdf = await loaPdf(port, { business: project?.name || '' });
  return { pdf, filename: `loa-${String(port.e164 || port.id).replace(/[^\d]/g, '')}.pdf` };
}
