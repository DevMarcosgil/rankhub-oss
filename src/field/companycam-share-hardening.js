// src/field/companycam-share-hardening.js
// CompanyCam Upgrade Wave 5: Hardening for public guest galleries (/g/:token/upload, /g/:token/comments)
// and embeddable customer widgets (/widgets/gallery.js?token=, /widgets/map.js?token=).
// Node 22 ESM, zero external deps.

const IMAGE_MAGIC_SIGNATURES = [
  { mime: 'image/jpeg', check: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', check: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/webp', check: (b) => b.length >= 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP' },
  { mime: 'image/heic', check: (b) => b.length >= 12 && b.slice(4, 8).toString('ascii') === 'ftyp' && ['heic', 'heix', 'mif1'].includes(b.slice(8, 12).toString('ascii')) },
];

export function validateGuestPhotoUpload({
  buffer,
  filename = 'photo.jpg',
  maxBytes = 15 * 1024 * 1024,
  linkAllowsUpload = false,
  existingGuestUploads = 0,
  maxGuestUploadsPerLink = 50,
} = {}) {
  if (!linkAllowsUpload) {
    return { ok: false, status: 403, error: 'This share link does not permit guest uploads' };
  }
  if (Number(existingGuestUploads) >= Number(maxGuestUploadsPerLink)) {
    return { ok: false, status: 429, error: `Guest upload limit reached for this link (${maxGuestUploadsPerLink})` };
  }
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    return { ok: false, status: 400, error: 'Empty upload payload' };
  }
  if (buffer.byteLength > maxBytes) {
    return { ok: false, status: 413, error: `Image exceeds max guest upload size (${maxBytes} bytes)` };
  }
  const head = buffer.slice(0, 256).toString('utf8').toLowerCase();
  if (head.includes('<svg') || head.includes('<html') || head.includes('<script') || head.includes('<?xml')) {
    return { ok: false, status: 415, error: 'Scriptable markup files (SVG/HTML/XML) are rejected' };
  }
  const matched = IMAGE_MAGIC_SIGNATURES.find((sig) => sig.check(buffer));
  if (!matched) {
    return { ok: false, status: 415, error: 'Unsupported or spoofed image format (only JPEG, PNG, WebP, HEIC allowed)' };
  }
  const safeFilename = String(filename || 'photo.jpg').replace(/[/\\]+/g, '_').replace(/[^\w.-]/g, '').slice(0, 120) || 'photo.jpg';
  return { ok: true, detectedMime: matched.mime, safeFilename, byteLength: buffer.byteLength };
}

export function sanitizeGuestComment({ authorName = '', body = '', linkAllowsComments = false } = {}) {
  if (!linkAllowsComments) {
    return { ok: false, status: 403, error: 'Comments are disabled on this share link' };
  }
  const cleanAuthor = String(authorName || 'Guest').replace(/[<>\r\n\0]/g, '').trim().slice(0, 80) || 'Guest';
  const cleanBody = String(body || '').replace(/[\0\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim().slice(0, 1000);
  if (!cleanBody) {
    return { ok: false, status: 400, error: 'Comment text cannot be empty' };
  }
  return { ok: true, authorName: cleanAuthor, body: cleanBody };
}

export function serializeSafeWidgetJson(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
