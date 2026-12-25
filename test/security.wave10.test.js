import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeMailHeader,
  validateRecipientList,
  validateFromSender,
  sanitizeMailAttachment,
  prepareSafeMailPayload,
} from '../src/security/mail-and-sender-guard.js';

test('Wave 10: strips CRLF and control characters from mail headers', () => {
  const dirty = 'Invoice #42\r\nBcc: attacker@evil.example\nX-Injected: 1\0';
  const clean = sanitizeMailHeader(dirty);
  assert.equal(/[\r\n\0]/.test(clean), false);
  assert.ok(clean.includes('Invoice #42'));
});

test('Wave 10: blocks DMARC-spoofed From domains and custom routing header overrides', () => {
  const spoofed = validateFromSender({ from: 'ceo@paypal.com', allowedDomains: ['ops.example.com', 'verticalagent.app'] });
  assert.equal(spoofed.ok, false);

  const override = prepareSafeMailPayload({
    to: 'customer@example.com',
    from: 'billing@ops.example.com',
    subject: 'Your receipt',
    headers: { 'Return-Path': 'bounce@evil.example' },
  });
  assert.equal(override.ok, false);
  assert.match(override.error, /Disallowed custom mail header/i);
});

test('Wave 10: enforces recipient caps and blocks dangerous executable/HTML/SVG attachments', () => {
  const bomb = Array.from({ length: 55 }, (_, i) => `u${i}@example.com`);
  const capRes = validateRecipientList(bomb, { maxRecipients: 50 });
  assert.equal(capRes.ok, false);

  const svgRes = sanitizeMailAttachment({ filename: '../../evil.svg', contentType: 'image/svg+xml', content: '<svg/>' });
  assert.equal(svgRes.ok, false);

  const pdfRes = sanitizeMailAttachment({ filename: '../report.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7') });
  assert.equal(pdfRes.ok, true);
  assert.equal(pdfRes.attachment.filename, '_report.pdf');
});
