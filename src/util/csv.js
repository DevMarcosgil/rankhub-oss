// Spreadsheet formula-injection guard (BUG-004, "CSV injection"). A text cell that starts with = + - @, a tab or a
// carriage return or newline (also after leading spaces) is run as a formula by Excel, Sheets and LibreOffice, so it gets a
// leading apostrophe and opens as text. A cell that is only a plain number ("-12.50", "+3", 1e3) cannot run and is
// left alone, so money and count columns stay numeric. Every CSV and XLSX export goes through this one function:
// toCsv / csvCell below, the .xlsx writer, the report CSV, the measure CSV and the CRM exports.
const FORMULA_START = /^\s*[=+\-@]|^[\t\r\n]/;
const PLAIN_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
export function formulaSafe(v) {
  if (typeof v !== 'string') return v;
  if (!FORMULA_START.test(v) || PLAIN_NUMBER.test(v.trim())) return v;
  return `'${v}`;
}
// One CSV cell: formula guard, then RFC 4180 quoting when needed. Objects are written as JSON.
export function csvCell(v) {
  if (v == null) return '';
  const s = formulaSafe(typeof v === 'object' ? JSON.stringify(v) : String(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// CSV export for every table. RFC 4180 quoting.
export function toCsv(columns, rows) {
  const esc = csvCell;
  const head = columns.map((c) => esc(c.label || c.key)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(r[c.key])).join(','));
  return [head, ...body].join('\r\n') + '\r\n';
}

// RFC 4180 reader for pasted sheet exports. Returns rows of cells; blank lines are dropped.
// strictQuotes also rejects a bare quote inside an unquoted cell (a"b); the default keeps it literally.
export function parseCsv(text, { maxBytes = 1000000, strictQuotes = false } = {}) {
  if (typeof text !== 'string') throw Object.assign(new Error('Paste CSV text'), { statusCode: 400 });
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw Object.assign(new Error('CSV is larger than 1 MB'), { statusCode: 400 });
  const rows = []; let row = []; let cell = ''; let quoted = false; let closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else { quoted = false; closed = true; } } else cell += c;
    } else if (c === '"' && !cell && !closed) quoted = true;
    else if (c === ',' || c === '\n' || c === '\r') {
      row.push(cell); cell = ''; closed = false;
      if (c !== ',') { if (c === '\r' && text[i + 1] === '\n') i++; if (row.some(v => v.trim())) rows.push(row); row = []; }
    } else {
      if (closed || (strictQuotes && c === '"')) throw Object.assign(new Error('Malformed CSV quoting'), { statusCode: 400 });
      cell += c;
    }
  }
  if (quoted) throw Object.assign(new Error('CSV has an unclosed quoted field'), { statusCode: 400 });
  row.push(cell); if (row.some(v => v.trim())) rows.push(row);
  return rows;
}
