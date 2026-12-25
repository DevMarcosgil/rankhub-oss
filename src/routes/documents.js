// Public estimate/invoice page (GHL lane batch B5): /d/<token> shows a sent estimate or an issued invoice, printable
// to PDF from the browser. A sent estimate can be accepted or declined here. There is no online payment button:
// payment providers are off. The business behind a token is resolved on the server only; drafts are never public.
import crypto from 'node:crypto';
import { respondEstimate } from '../crm/payments.js';
import { consumeRateLimit, wantsJson } from '../security.js';
import { publicFinancing } from '../crm/payments-extra.js'; // 109: display-only financing line on estimates
import { features } from '../field/settings.js';
import { publicStatus } from '../crm/online-pay.js'; // wave 2 lane 17: the invoice pay button
import { invoicePayUrl } from '../crm/invoice-pay-box.js';
import { documentPdf, pdfFilename } from '../crm/invoice-pdf.js'; // r11-crm BQ-04: server-built PDFs
import { documentBrand } from '../crm/doc-brand.js'; // branded documents: company header like our bids (page + PDF)
import { resolvePublic, recordView, recordAnswer, publicDocFile, publicProductImage, downloadHeaders } from '../crm/pay-attach-w61.js'; // W6.1: recipients' own links, attachments, product pictures
import { chooseOptions, payRedirectFor } from '../crm/pay-extras-w64d.js'; // lane A: D-A1-148 optional items, D-A1-147 redirect after paying
import { config } from '../config.js';
import { one } from '../db.js';
import { translator } from '../i18n.js';

// I18N_ES: a customer document speaks the workspace's language (workspaces.language, migration 353) — the
// page labels and the PDF labels resolve through the same catalog as the app (src/i18n.js).
const docLang = async (doc) => {
  if (!doc) return 'en';
  const w = await one('SELECT language FROM workspaces WHERE id = ?', [doc.workspace_id]).catch(() => null);
  return w?.language === 'es' ? 'es' : 'en';
};

export default async function documentRoutes(app) {
  const KIND = { invoice: 'Invoice', estimate: 'Estimate', credit: 'Credit' };
  // 109: the business's financing terms (when its toggle is on) for estimates, and its logo + colour tokens.
  const extras = async (doc) => {
    if (!doc) return {};
    const on = await features(doc.workspace_id);
    const payOnline = doc.kind === 'invoice' && ['issued', 'partial'].includes(doc.status) ? (await publicStatus({ workspaceId: doc.workspace_id, projectId: doc.project_id }, 'invoice')).ready : false;
    const brand = await documentBrand(doc);
    return { financing: on['jobs.financing_calc'] ? await publicFinancing(doc) : [], branding: brand.branding, brand, payOnline };
  };
  const view = async (reply, doc, extra = {}) => { const lang = await docLang(doc); return reply.view('public/document.ejs', { customerDoc: true, payKey: crypto.randomUUID(), title: doc ? `${KIND[doc.kind] || 'Document'} ${doc.number}` : 'Document unavailable', doc, error: null, financing: [], optionsOn: config.crm.estimateOptionalItems === true, lang, tr: translator(lang), ...(await extras(doc)), ...extra }, { layout: 'layout-public.ejs' }); };

  // r11-crm BQ-04: /d/<token>.pdf (and /d/<token>?format=pdf) is the same sent/issued document as a server-built PDF.
  // A draft is never public, so it has no PDF here either (staff download drafts from the Payments page).
  const sendPdf = async (reply, doc) => {
    const bytes = await documentPdf(doc, await documentBrand(doc), { payUrl: await invoicePayUrl(doc), lang: await docLang(doc) });
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${pdfFilename(doc)}"`).send(Buffer.from(bytes));
  };
  app.get('/d/:token', async (req, reply) => {
    if (!await consumeRateLimit(`doc-view:${req.ip}`, { limit: 120, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const raw = String(req.params.token || '');
    const asPdf = raw.endsWith('.pdf') || req.query?.format === 'pdf';
    const found = await resolvePublic(raw.replace(/\.pdf$/, ''));
    const doc = found?.doc || null;
    if (asPdf) return doc && KIND[doc.kind] ? sendPdf(reply, doc) : reply.code(404).send({ error: 'Document unavailable' }); // a proposal row has its own /p/ PDF
    if (!doc) { reply.code(404); return wantsJson(req) ? { error: 'Document unavailable' } : view(reply, null); }
    if (found.recipient) await recordView(found.recipient); // W6.1 D-A6-020: each person's own views are counted
    if (req.query?.paid === '1' && !wantsJson(req)) { const to = await payRedirectFor(doc); if (to) return reply.redirect(to, 303); } // lane A D-A1-147 (flag payRedirect): the business's own page after paying
    if (wantsJson(req)) return { kind: doc.kind, number: doc.number, status: doc.status, total_cents: Number(doc.total_cents), balance_cents: doc.balance_cents, lines: doc.lines.map((l) => ({ description: l.description, quantity_milli: Number(l.quantity_milli), unit_price_cents: Number(l.unit_price_cents), line_total_cents: Number(l.line_total_cents) })) };
    return view(reply, doc);
  });

  app.post('/d/:token', async (req, reply) => {
    if (!await consumeRateLimit(`doc-respond:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const found = await resolvePublic(req.params.token);
    const doc = found?.doc || null;
    if (!doc) return reply.code(404).send({ error: 'Document unavailable' });
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    try {
      // W6.1 D-A6-020: a recipient's answer is kept on their own row; the estimate itself still takes the first answer only.
      const kept = found.recipient ? await recordAnswer(found.recipient, req.body?.answer) : false;
      // Lane A D-A1-148: Accept carries the boxes the customer ticked (options_present=1), so a tick that was never saved is not lost when the choice locks.
      if (config.crm.estimateOptionalItems && req.body?.answer === 'accepted' && String(req.body?.options_present) === '1' && doc.status === 'sent') await chooseOptions(doc, req.body);
      let out;
      try { out = await respondEstimate({ workspaceId: doc.workspace_id, projectId: doc.project_id, userId: null }, { document_id: doc.id, answer: req.body?.answer }); }
      catch (e) { if (!(kept && e.crm && e.statusCode === 409)) throw e; out = { id: doc.id, status: doc.status, recorded_for_you: true }; }
      if (json) return out;
      return reply.redirect(`/d/${doc.public_token}`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return json ? { error: e.message } : view(reply, doc, { error: e.message });
    }
  });

  // Lane A D-A1-148 (flag estimateOptionalItems): the customer ticks the optional items they want on a sent estimate; the total follows.
  // Same resolution and rate limit as answering the estimate. Off, the address does not exist.
  app.post('/d/:token/options', async (req, reply) => {
    if (!config.crm.estimateOptionalItems) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`doc-respond:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const doc = (await resolvePublic(req.params.token))?.doc || null;
    if (!doc) return reply.code(404).send({ error: 'Document unavailable' });
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    try {
      const out = await chooseOptions(doc, req.body || {});
      if (json) return out;
      return reply.redirect(`/d/${doc.public_token}`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return json ? { error: e.message } : view(reply, doc, { error: e.message });
    }
  });

  // W6.1 GHL-142: a file the business attached to this document; GHLD-15: the picture of a product that is a line on it.
  // Same resolution, rate limit and "unavailable" answer as the page; the file must belong to exactly this document.
  const sendFile = async (req, reply, pick) => {
    if (!await consumeRateLimit(`doc-file:${req.ip}`, { limit: 240, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const found = await resolvePublic(String(req.params.token || ''));
    if (!found) return reply.code(404).send({ error: 'Document unavailable' });
    const file = await pick(found.doc, req.params.id);
    if (!file) return reply.code(404).send({ error: 'Document unavailable' });
    for (const [k, v] of Object.entries(downloadHeaders(file, { inline: req.query?.inline === '1' || req.url.includes('/img/') }))) reply.header(k, v);
    return reply.send(file.buffer);
  };
  app.get('/d/:token/files/:id', (req, reply) => sendFile(req, reply, publicDocFile));
  app.get('/d/:token/img/:id', (req, reply) => sendFile(req, reply, publicProductImage));
}
