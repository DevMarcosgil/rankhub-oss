// test/crm.invoice-pay-box.pure.test.js - the "Pay online" box on the invoice PDF: when it prints, what it encodes. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { payBoxDecision, payableInvoice, publicPayUrl } from '../src/crm/invoice-pay-box.js';
import { documentPdf } from '../src/crm/invoice-pdf.js';
import { qrMatrix } from '../src/field/qr.js';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const URL_OK = publicPayUrl(TOKEN, 'https://ops.example.com/');
const inv = (o = {}) => ({ id: 7, kind: 'invoice', status: 'issued', number: 'INV-7', title: 'Roof repair', total_cents: 125000, paid_cents: 0, credited_cents: 0, lines: [], payments: [], contact: { name: 'Ivy Invoice' }, snapshot: null, issue_date: '2026-11-01', due_date: '2026-11-15', ...o });
// The PDF as text with every Flate content stream opened, so drawing operators can be counted.
const text = (bytes) => {
  const buf = Buffer.from(bytes); let out = buf.toString('latin1'); let at = 0;
  for (;;) {
    const a = buf.indexOf('stream', at); if (a < 0) break;
    const b = buf.indexOf('endstream', a); if (b < 0) break;
    let st = a + 6; if (buf[st] === 13) st++; if (buf[st] === 10) st++; // CRLF or LF after the keyword
    try { out += `${String.fromCharCode(10)}${inflateSync(buf.subarray(st, b)).toString('latin1')}`; } catch { /* not a Flate stream */ }
    at = b + 9;
  }
  return out;
};

test('the public pay URL is origin + /d/<token> only', () => {
  assert.equal(URL_OK, `https://ops.example.com/d/${TOKEN}`);
  assert.ok(!/[?#]/.test(URL_OK));
});

test('decision: prints only for an issued or part-paid invoice with a balance when online payment is ready', () => {
  const on = { ready: true, url: URL_OK };
  assert.deepEqual(payBoxDecision(inv(), on), { show: true, url: URL_OK });
  assert.equal(payBoxDecision(inv({ status: 'partial', paid_cents: 1000 }), on).show, true);
  assert.equal(payBoxDecision(inv(), { ready: false, url: URL_OK }).show, false, 'not ready');
  assert.equal(payBoxDecision(inv(), { ready: true, url: '' }).show, false, 'no url');
  assert.equal(payBoxDecision(inv(), { ready: true, url: 'javascript:alert(1)' }).show, false, 'only http(s)');
  for (const status of ['draft', 'void', 'paid']) assert.equal(payBoxDecision(inv({ status }), on).show, false, status);
  assert.equal(payBoxDecision(inv({ kind: 'estimate', status: 'sent' }), on).show, false, 'estimate');
  assert.equal(payBoxDecision(inv({ kind: 'credit' }), on).show, false, 'credit note');
  assert.equal(payBoxDecision(inv({ paid_cents: 125000 }), on).show, false, 'zero balance');
  assert.equal(payBoxDecision(inv({ credited_cents: 125000 }), on).show, false, 'fully credited');
  assert.equal(payableInvoice(inv({ balance_cents: 0 })), false, 'view balance wins');
});

test('PDF: the link annotation carries the exact URL and the QR squares are the exact matrix for that URL', async () => {
  const base = text(await documentPdf(inv()));
  const withBox = text(await documentPdf(inv(), undefined, { payUrl: URL_OK }));
  assert.ok(!base.includes(URL_OK) && !base.includes('PAY ONLINE'));
  assert.match(withBox, /\/Subtype \/Link/);
  assert.ok(withBox.includes(`(${URL_OK})`), 'URI action holds the full URL');
  const rects = (s) => (s.match(/^h$/gm) || []).length; // pdf-lib draws a rectangle as "m l l l h"
  const dark = qrMatrix(URL_OK).flat().filter(Boolean).length;
  assert.equal(rects(withBox) - rects(base), dark + 2, 'one square per dark module, plus the frame and the white plate');
  assert.ok(qrMatrix(URL_OK).length >= 25, 'a real QR code');
});

test('PDF: no pay URL means the paper is byte-for-byte the old one; estimates ignore a pay URL', async () => {
  const a = await documentPdf(inv()); const b = await documentPdf(inv(), undefined, {});
  assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(b)), 0);
  const est = text(await documentPdf(inv({ kind: 'estimate', status: 'sent' }), undefined, { payUrl: URL_OK }));
  assert.ok(!est.includes(URL_OK));
  const paid = text(await documentPdf(inv({ status: 'paid', paid_cents: 125000 }), undefined, { payUrl: URL_OK }));
  assert.ok(!paid.includes(URL_OK));
});
