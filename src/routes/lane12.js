// GHL parity lane 12 (2026-10-19), public routes. None needs a session; each answers one narrow question from a token or code.
//   GET /cd/<token>.gif|.json|.js  a countdown timer's image, its time left, or the page script (src/crm/countdown.js)
//   GET /a/<code>                  an affiliate's tracked link: counts the click and forwards to the stored landing page only
//   GET /affiliate/<token>         an affiliate's own page: links, leads, commissions and payouts, by private link
import { affiliatePortalPage } from './agency.js'; // wave 2 lane 15: the agency kind of affiliate link shares this path
import { consumeRateLimit } from '../security.js';
import { imageFor, jsonFor, pageScript, TOKEN_RE } from '../crm/countdown.js';
import { clickLink, portalData, subSignup, outsideLead, outsideScriptFor, recordTaxForm } from '../crm/affiliates.js';
import { LINK_CODE, AFF_CODE } from '../crm/affiliate-rules.js';
import { money } from '../crm/affiliate-rules.js';
import { config } from '../config.js';
import { one } from '../db.js';
import { hashToken } from '../util/token-hash.js';
import { putBytes, typeOf, readLocal } from '../field/files.js';

export default async function lane12Routes(app) {
  app.get('/cd/:file', async (req, reply) => {
    const m = /^([a-f0-9]{32})\.(gif|json|js)$/.exec(String(req.params.file || ''));
    if (!m || !TOKEN_RE.test(m[1])) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`cd:${req.ip}`, { limit: 240, seconds: 60 }).catch(() => true)) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    const viewer = typeof req.query?.k === 'string' ? req.query.k.slice(0, 40) : '';
    if (m[2] === 'js') {
      return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff').send(pageScript(m[1]));
    }
    if (m[2] === 'json') {
      const j = await jsonFor(m[1], viewer);
      if (!j) return reply.code(404).send({ error: 'not_found' });
      return reply.header('Cache-Control', 'no-store').header('Access-Control-Allow-Origin', '*').send(j);
    }
    const gif = await imageFor(m[1], viewer);
    if (!gif) return reply.code(404).send({ error: 'not_found' });
    // No caching: an email client that keeps the first answer would show a frozen clock.
    return reply.type('image/gif').header('Cache-Control', 'no-cache, no-store, max-age=0, must-revalidate').header('X-Content-Type-Options', 'nosniff').send(gif);
  });

  app.get('/a/:code', async (req, reply) => {
    const code = String(req.params.code || '');
    if (!LINK_CODE.test(code)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`aff:${req.ip}`, { limit: 120, seconds: 60 }).catch(() => true)) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    const to = await clickLink(code);
    if (!to) return reply.code(404).send({ error: 'not_found' });
    return reply.header('Cache-Control', 'no-store').redirect(to, 302);
  });

  app.get('/affiliate/:token', async (req, reply) => {
    if (String(req.params.token || '').startsWith('rha_')) return affiliatePortalPage(req, reply); // an agency affiliate's link (src/routes/agency.js)
    if (!await consumeRateLimit(`aff-portal:${req.ip}`, { limit: 60, seconds: 60 }).catch(() => true)) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    const data = await portalData(String(req.params.token || ''));
    reply.header('X-Robots-Tag', 'noindex, nofollow').header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (!data) reply.code(404);
    return reply.view('public/affiliate-portal.ejs', { title: 'Affiliate portal', data, money, token: String(req.params.token || '') }, { layout: 'layout-public.ejs' });
  });

  // ---------- Batch P public affiliate routes ----------
  // D-A5-071: a sub-affiliate signs up from a parent's link. The sign-up starts pending; staff approve it.
  app.get('/affiliate/join/:code', async (req, reply) => {
    if (!config.crm.affiliateTiers) return reply.code(404).send({ error: 'not_found' });
    const code = String(req.params.code || '').trim().toLowerCase();
    const parent = AFF_CODE.test(code) ? await one("SELECT ct.name FROM crm_affiliates a JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id WHERE a.code=? AND a.status='active'", [code]) : null;
    reply.header('X-Robots-Tag', 'noindex, nofollow').header('Cache-Control', 'no-store');
    if (!parent) reply.code(404);
    return reply.view('public/affiliate-join.ejs', { title: 'Join as an affiliate', code, parent: parent?.name || null, done: false, error: null }, { layout: 'layout-public.ejs' });
  });
  app.post('/affiliate/join/:code', async (req, reply) => {
    if (!config.crm.affiliateTiers) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`aff-join:${req.ip}`, { limit: 20, seconds: 900 }).catch(() => true)) return reply.code(429).send({ error: 'rate_limited' });
    const code = String(req.params.code || '').trim().toLowerCase();
    reply.header('X-Robots-Tag', 'noindex, nofollow').header('Cache-Control', 'no-store');
    try {
      await subSignup(code, req.body || {});
      return reply.view('public/affiliate-join.ejs', { title: 'Join as an affiliate', code, parent: null, done: true, error: null }, { layout: 'layout-public.ejs' });
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode || 400);
      return reply.view('public/affiliate-join.ejs', { title: 'Join as an affiliate', code, parent: null, done: false, error: e.message }, { layout: 'layout-public.ejs' });
    }
  });
  // D-A5-078: the affiliate uploads their tax form (PDF only) from their portal. Staff download it from the
  // Affiliate Manager page; it is never served publicly.
  app.post('/affiliate/:token/tax-form', async (req, reply) => {
    if (!config.crm.affiliateTaxForms) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`aff-tax:${req.ip}`, { limit: 10, seconds: 900 }).catch(() => true)) return reply.code(429).send({ error: 'rate_limited' });
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{32}$/.test(token)) return reply.code(404).send({ error: 'not_found' });
    const a = await one("SELECT * FROM crm_affiliates WHERE portal_hash=? AND status<>'blocked'", [hashToken(token)]);
    if (!a) return reply.code(404).send({ error: 'not_found' });
    const f = (req.body || {}).taxform;
    try {
      if (!f?.upload) { const e = new Error('Choose the PDF of your tax form.'); e.crm = true; e.statusCode = 400; throw e; }
      if (!/\.pdf$/i.test(String(f.filename || ''))) { const e = new Error('The tax form must be a PDF.'); e.crm = true; e.statusCode = 400; throw e; }
      const { mime } = typeOf(f.filename, 'application/pdf');
      const put = await putBytes({ workspaceId: Number(a.workspace_id), projectId: Number(a.project_id) }, f.buffer);
      await recordTaxForm(a, { filename: f.filename, storageKey: put.storage_key });
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode || 400).send({ error: e.message });
    }
    return reply.redirect(`/affiliate/${token}`, 303);
  });
  // D-A5-077: the capture script for an outside website, and the lead endpoint it posts to.
  app.get('/affiliate/script/:campaignId.js', async (req, reply) => {
    if (!config.crm.affiliateOutsideSite) return reply.code(404).send({ error: 'not_found' });
    const id = Number(req.params.campaignId) || 0;
    if (!id) return reply.code(404).send({ error: 'not_found' });
    return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff')
      .send(outsideScriptFor({ workspaceId: 0, projectId: 0 }, id));
  });
  // D-A5-078: staff download of an affiliate's tax form. Deliberately NOT a public path: the session gate applies
  // (a signed-in user of the affiliate's own workspace only), because the file holds tax ID numbers.
  app.get('/affiliate/tax-form/:affiliateId', async (req, reply) => {
    if (!config.crm.affiliateTaxForms) return reply.code(404).send({ error: 'not_found' });
    const wid = Number(req.auth?.workspace?.id || 0);
    if (!wid) return reply.code(404).send({ error: 'not_found' });
    const a = await one('SELECT tax_form_key, tax_form_name FROM crm_affiliates WHERE id=? AND workspace_id=?', [Number(req.params.affiliateId) || 0, wid]);
    if (!a?.tax_form_key) return reply.code(404).send({ error: 'not_found' });
    const buf = await readLocal(a.tax_form_key);
    if (!buf) return reply.code(404).send({ error: 'not_found' });
    return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${String(a.tax_form_name || 'tax-form.pdf').replace(/["\\]/g, '')}"`).header('Cache-Control', 'private, no-store').send(buf);
  });
  app.options('/affiliate/lead', async (req, reply) => reply.header('Access-Control-Allow-Origin', '*').header('Access-Control-Allow-Methods', 'POST').header('Access-Control-Allow-Headers', 'Content-Type').code(204).send());
  app.post('/affiliate/lead', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    if (!config.crm.affiliateOutsideSite) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`aff-lead:${req.ip}`, { limit: 30, seconds: 60 }).catch(() => true)) return reply.code(429).send({ error: 'rate_limited' });
    let body = req.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    try { return await outsideLead(body); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
}
