// src/security/mail-and-sender-guard.js
// Defensive outbound email guard for src/integrations/mail.js (sendMail) and all 18 mail callers.
// Prevents SMTP header injection (CR/LF), recipient-list bombs, DMARC-breaking From spoofing,
// and dangerous attachment filenames or MIME types. Node 22 ESM, zero external deps.

const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const BLOCKED_ATTACHMENT_EXTS = new Set([
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.pif', '.vbs', '.vbe',
  '.js', '.jse', '.mjs', '.cjs', '.wsf', '.wsh', '.ps1', '.psm1', '.sh',
  '.html', '.htm', '.xhtml', '.svg', '.hta', '.jar', '.dll', '.dylib', '.so',
  '.app', '.dmg', '.pkg', '.deb', '.rpm', '.lnk', '.reg',
]);

const BLOCKED_ATTACHMENT_MIMES = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'application/javascript',
  'text/javascript',
  'text/html',
  'image/svg+xml',
]);

export function sanitizeMailHeader(value, { maxLen = 250 } = {}) {
  if (value === null || value === undefined) return '';
  const cleaned = String(value)
    .replace(/[\r\n\0\u2028\u2029]+/g, ' ')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function isValidEmailAddress(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.length > 254) return false;
  if (/[\r\n\0<>]/.test(s)) return false;
  const at = s.lastIndexOf('@');
  if (at <= 0 || at > 64) return false;
  return EMAIL_RE.test(s);
}

export function validateRecipientList(input, { maxRecipients = 50, field = 'to' } = {}) {
  const arr = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const seen = new Set();
  const valid = [];
  for (const item of arr) {
    const email = String(item || '').trim().toLowerCase();
    if (!isValidEmailAddress(email)) {
      return { ok: false, error: `Invalid email address in ${field}`, invalid: item };
    }
    if (!seen.has(email)) {
      seen.add(email);
      valid.push(email);
    }
    if (valid.length > maxRecipients) {
      return { ok: false, error: `Recipient count exceeds limit (${maxRecipients}) in ${field}` };
    }
  }
  return { ok: true, recipients: valid };
}

export function validateFromSender({ from, allowedDomains = ['ops.example.com', 'verticalagent.app'], defaultFrom = '' } = {}) {
  const candidate = String(from || defaultFrom || '').trim().toLowerCase();
  if (!isValidEmailAddress(candidate)) {
    return { ok: false, error: 'Invalid sender email address' };
  }
  const domain = candidate.slice(candidate.lastIndexOf('@') + 1);
  const normalizedAllowed = allowedDomains.map((d) => String(d || '').trim().toLowerCase()).filter(Boolean);
  if (normalizedAllowed.length > 0 && !normalizedAllowed.includes(domain)) {
    return { ok: false, error: `Sender domain "${domain}" is not in the verified sending allowlist` };
  }
  return { ok: true, from: candidate, domain };
}

export function sanitizeMailAttachment(att, { maxBytes = 10 * 1024 * 1024 } = {}) {
  if (!att || typeof att !== 'object') {
    return { ok: false, error: 'Attachment must be an object' };
  }
  const rawName = sanitizeMailHeader(att.filename || 'attachment', { maxLen: 180 });
  const baseName = rawName.replace(/[/\\]+/g, '_').replace(/^\.+/, '').trim() || 'attachment';
  const dot = baseName.lastIndexOf('.');
  const ext = dot >= 0 ? baseName.slice(dot).toLowerCase() : '';
  if (BLOCKED_ATTACHMENT_EXTS.has(ext)) {
    return { ok: false, error: `Blocked attachment extension: ${ext}` };
  }
  const mime = sanitizeMailHeader(att.contentType || 'application/octet-stream', { maxLen: 100 }).toLowerCase().split(';')[0].trim();
  if (BLOCKED_ATTACHMENT_MIMES.has(mime)) {
    return { ok: false, error: `Blocked attachment MIME type: ${mime}` };
  }
  const byteLength = typeof att.byteLength === 'number'
    ? att.byteLength
    : Buffer.isBuffer(att.content)
      ? att.content.byteLength
      : typeof att.content === 'string'
        ? Buffer.byteLength(att.content, 'utf8')
        : 0;
  if (byteLength > maxBytes) {
    return { ok: false, error: `Attachment exceeds max size (${maxBytes} bytes)` };
  }
  return {
    ok: true,
    attachment: {
      ...att,
      filename: baseName,
      contentType: mime,
      byteLength,
    },
  };
}

export function prepareSafeMailPayload(payload = {}, opts = {}) {
  const {
    allowedFromDomains = ['ops.example.com', 'verticalagent.app'],
    defaultFrom = 'noreply@ops.example.com',
    maxTotalRecipients = 50,
    maxAttachments = 10,
    maxAttachmentBytes = 10 * 1024 * 1024,
  } = opts;

  const toRes = validateRecipientList(payload.to, { maxRecipients: maxTotalRecipients, field: 'to' });
  if (!toRes.ok) return toRes;
  if (toRes.recipients.length === 0) return { ok: false, error: 'At least one valid "to" recipient is required' };

  const ccRes = validateRecipientList(payload.cc || [], { maxRecipients: maxTotalRecipients, field: 'cc' });
  if (!ccRes.ok) return ccRes;

  const bccRes = validateRecipientList(payload.bcc || [], { maxRecipients: maxTotalRecipients, field: 'bcc' });
  if (!bccRes.ok) return bccRes;

  const totalRecipients = toRes.recipients.length + ccRes.recipients.length + bccRes.recipients.length;
  if (totalRecipients > maxTotalRecipients) {
    return { ok: false, error: `Total recipients (${totalRecipients}) exceeds limit (${maxTotalRecipients})` };
  }

  const fromRes = validateFromSender({ from: payload.from, allowedDomains: allowedFromDomains, defaultFrom });
  if (!fromRes.ok) return fromRes;

  let replyTo = '';
  if (payload.replyTo) {
    const rt = String(payload.replyTo).trim().toLowerCase();
    if (!isValidEmailAddress(rt)) return { ok: false, error: 'Invalid replyTo email address' };
    replyTo = rt;
  }

  const subject = sanitizeMailHeader(payload.subject || '', { maxLen: 200 });
  const fromName = sanitizeMailHeader(payload.fromName || '', { maxLen: 120 });

  const safeHeaders = {};
  if (payload.headers && typeof payload.headers === 'object') {
    for (const [k, v] of Object.entries(payload.headers)) {
      const cleanKey = sanitizeMailHeader(k, { maxLen: 64 }).replace(/[^a-zA-Z0-9-]/g, '');
      if (!cleanKey) continue;
      if (/^(from|to|cc|bcc|reply-to|return-path|sender|received|dkim-signature)$/i.test(cleanKey)) {
        return { ok: false, error: `Disallowed custom mail header: ${cleanKey}` };
      }
      safeHeaders[cleanKey] = sanitizeMailHeader(v, { maxLen: 250 });
    }
  }

  const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  if (rawAttachments.length > maxAttachments) {
    return { ok: false, error: `Attachment count exceeds limit (${maxAttachments})` };
  }
  const attachments = [];
  for (const att of rawAttachments) {
    const res = sanitizeMailAttachment(att, { maxBytes: maxAttachmentBytes });
    if (!res.ok) return res;
    attachments.push(res.attachment);
  }

  return {
    ok: true,
    payload: {
      to: toRes.recipients,
      cc: ccRes.recipients,
      bcc: bccRes.recipients,
      from: fromRes.from,
      fromName,
      replyTo,
      subject,
      text: typeof payload.text === 'string' ? payload.text : '',
      html: typeof payload.html === 'string' ? payload.html : '',
      headers: safeHeaders,
      attachments,
    },
  };
}
