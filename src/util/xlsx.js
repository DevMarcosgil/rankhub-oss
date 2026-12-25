// Minimal .xlsx writer: a zip (src/util/zip.js) of the five XML parts Excel needs, one worksheet per table,
// inline strings (no shared-string table), numbers as numbers. No styles, no formulas, no dependency.
// xlsxBuffer([{ name, columns: [{ key, label, kind? }], rows }]) -> Buffer. A column with kind 'money' writes
// dollars (cents / 100) so the sheet adds up in Excel; everything else is written as typed.
import { zipBuffer } from './zip.js';
import { formulaSafe } from './csv.js';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Excel refuses control characters inside a cell.
const clean = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
// Excel's cell limit is 32,767 characters of TEXT, so the value is cut before it is escaped (cutting after could
// split "&amp;" and leave a broken entity that makes Excel refuse the file), and never between a surrogate pair.
export const MAX_CELL = 32767;
export function cellText(s) {
  let t = clean(s);
  if (t.length > MAX_CELL) { t = t.slice(0, MAX_CELL); if (/[\ud800-\udbff]$/.test(t)) t = t.slice(0, -1); }
  return esc(t);
}
const sheetName = (n, i) => clean(String(n || `Sheet${i + 1}`)).replace(/[\\/*?:[\]]/g, ' ').slice(0, 31) || `Sheet${i + 1}`;

export function cellRef(col, row) {
  let s = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return `${s}${row + 1}`;
}
function cell(col, row, v, kind) {
  const ref = cellRef(col, row);
  if (v == null || v === '') return '';
  if (kind === 'money' && Number.isFinite(Number(v))) return `<c r="${ref}"><v>${Number(v) / 100}</v></c>`;
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
  if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
  if (v instanceof Date) return `<c r="${ref}" t="inlineStr"><is><t>${esc(v.toISOString().slice(0, 19).replace('T', ' '))}</t></is></c>`;
  // Inline strings are never evaluated by Excel, but the file is often re-saved as CSV or pasted into Sheets (BUG-004).
  const s = formulaSafe(typeof v === 'object' ? JSON.stringify(v) : String(v));
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${cellText(s)}</t></is></c>`;
}
export function sheetXml({ columns = [], rows = [] }) {
  const lines = [`<row r="1">${columns.map((c, i) => cell(i, 0, c.label || c.key, 'text')).join('')}</row>`];
  rows.forEach((r, ri) => lines.push(`<row r="${ri + 2}">${columns.map((c, ci) => cell(ci, ri + 1, r[c.key], c.kind)).join('')}</row>`));
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${lines.join('')}</sheetData></worksheet>`;
}

export function xlsxBuffer(sheets) {
  const list = (sheets.length ? sheets : [{ name: 'Sheet1', columns: [], rows: [] }]).slice(0, 50);
  const entries = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${list.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${list.map((s, i) => `<sheet name="${esc(sheetName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` },
    ...list.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) })),
  ];
  return zipBuffer(entries);
}
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
