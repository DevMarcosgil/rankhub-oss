/**
 * RankHub Pre-Launch Security Hardening — Formula-Safe CSV & Secure Export Headers.
 */

const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@\t\r]/;

export function safeCsvCell(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (FORMULA_TRIGGER_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function safeExportFilename(rawName, ext = 'csv') {
  const cleanExt = String(ext || 'csv').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'csv';
  const stem = String(rawName || 'export')
    .replace(/[\r\n\x00"]/g, '')
    .replace(new RegExp(`\\.${cleanExt}$`, 'i'), '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'export';
  return `${stem}.${cleanExt}`;
}

export function buildSafeCsv(columns, rows) {
  const header = columns.map((c) => safeCsvCell(c.label ?? c.key)).join(',');
  const lines = [header];
  for (const row of rows) {
    lines.push(columns.map((c) => safeCsvCell(row?.[c.key])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export function sendSecureCsv(reply, { filename, csv }) {
  const safeName = safeExportFilename(filename, 'csv');
  return reply
    .header('Content-Type', 'text/csv; charset=utf-8')
    .header('Content-Disposition', `attachment; filename="${safeName}"`)
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Robots-Tag', 'noindex, nofollow')
    .send(csv);
}
