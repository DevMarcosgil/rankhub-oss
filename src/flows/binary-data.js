// n8n 3.x Binary Data & Attachment Pipeline for RankHub Flows
// Provides safe base64 binary envelopes with size limits, SHA-256 digests,
// and deterministic CSV / JSON / Markdown / Text encoders & extractors.

import crypto from 'node:crypto';

export const MAX_BINARY_BYTES = 10 * 1024 * 1024; // 10 MB hard ceiling

export function createBinaryEnvelope({ fileName = 'file.txt', mimeType = 'text/plain', content = '' }) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  if (buf.length > MAX_BINARY_BYTES) {
    throw new Error(`binary_exceeds_max_bytes_${MAX_BINARY_BYTES}`);
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    fileName: String(fileName || 'file.txt').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 160),
    mimeType: String(mimeType || 'application/octet-stream').slice(0, 120),
    size: buf.length,
    sha256,
    base64: buf.toString('base64'),
  };
}

export function decodeBinaryToUtf8(envelope) {
  if (!envelope || typeof envelope.base64 !== 'string') {
    throw new Error('invalid_binary_envelope');
  }
  const buf = Buffer.from(envelope.base64, 'base64');
  if (buf.length > MAX_BINARY_BYTES) {
    throw new Error(`binary_exceeds_max_bytes_${MAX_BINARY_BYTES}`);
  }
  return buf.toString('utf8');
}

export function rowsToCsvString(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r || {})))];
  const esc = (v) => {
    const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [keys.map(esc).join(',')];
  for (const r of rows) {
    lines.push(keys.map((k) => esc(r?.[k])).join(','));
  }
  return lines.join('\n');
}

export function parseCsvString(csvText) {
  const lines = String(csvText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const splitLine = (line) => {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"' && inQuotes) {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  };
  const headers = splitLine(lines[0]);
  return lines.slice(1).map((line) => {
    const vals = splitLine(line);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = vals[idx] ?? '';
    });
    return obj;
  });
}

export function rowsToMarkdownTable(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r || {})))];
  const header = `| ${keys.join(' | ')} |`;
  const sep = `| ${keys.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${keys.map((k) => String(r?.[k] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

export function verifyBinaryEnvelope(envelope, { allowedMimeTypes = null, maxBytes = MAX_BINARY_BYTES, expectedSha256 = null } = {}) {
  if (!envelope || typeof envelope.base64 !== 'string') {
    return { valid: false, reason: 'missing_binary_envelope' };
  }
  const buf = Buffer.from(envelope.base64, 'base64');
  if (buf.length > maxBytes) {
    return { valid: false, reason: `size_exceeds_limit:${buf.length}>${maxBytes}` };
  }
  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (envelope.sha256 && envelope.sha256 !== actualSha) {
    return { valid: false, reason: 'sha256_mismatch' };
  }
  if (expectedSha256 && expectedSha256 !== actualSha) {
    return { valid: false, reason: 'expected_sha256_mismatch' };
  }
  if (Array.isArray(allowedMimeTypes) && allowedMimeTypes.length > 0 && !allowedMimeTypes.includes(envelope.mimeType)) {
    return { valid: false, reason: `mime_not_allowed:${envelope.mimeType}` };
  }
  return { valid: true, size: buf.length, sha256: actualSha, mimeType: envelope.mimeType };
}
