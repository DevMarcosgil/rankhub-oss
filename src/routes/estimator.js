// src/routes/estimator.js — the public Instant Estimator (migration 258, Roofr parity lane 3).
//   GET  /estimate/:token   the homeowner form (public; src/security.js isPublicPath)
//   POST /estimate/:token   address + contact in; a CRM lead and a Field job card out; a price range only when all three
//                           gates hold (src/field/estimator-core.js decide()), otherwise "we will contact you".
// The token is 43 base64url characters; only its SHA-256 is stored (src/field/estimator.js). An unknown, malformed, replaced or
// turned-off token answers one 404 page. The workspace and project come from the link's row, never from the request. Limits
// and the honeypot match the public form (/f/:token); the request log masks the token (src/app.js redactUrl).
import crypto from 'node:crypto';
import { consumeRateLimit, wantsJson } from '../security.js';
import { estimatorByToken, submitEstimate, reviseBuildings, chooseMaterial, requestHumanMeasure, logEvent, reviewEstimate, manualEstimate, traceSave, mapSave, mapDraftSave, mapDraftDiscard, mapDraftFor, mapCurrent, mapPitchRequest, submissionPin, structuresForSubmission, chooseStructures, aerialJpeg, MANUAL_LABEL, publicBrandOf } from '../field/estimator.js';
import { MEASURE_KEYS, EDGE_TYPES, SLOPED_EDGES, PITCH_MIN, PITCH_MAX } from '../field/measure.js';
import { SNAP_FT } from '../field/geometry.js';
import { sourceFor, NO_SOURCE_ATTRIBUTION } from '../field/imagery-sources.js';
import { createImageryProxy, measureRouteDeps, MIN_Z, MAX_Z } from './measure.js';
import { TOTAL_LABEL, EDGE_LABEL } from '../field/pdf.js';
import { estimatorPdf } from '../field/estimator-pdf.js';
import { MATERIALS, BANDS } from '../field/estimator-core.js';
import { QUESTIONS, BAND_LABEL, BAND_KEYS, printSuppressionCss, publicPitchChoices } from '../field/estimator-pages.js';
import { formatEstimatorView } from '../field/roofr-estimator-compat.js';
import { money } from '../field/store.js';
import { blocksFor } from '../field/estimator-brand.js';
import { answerSuggest } from './address-suggest.js';
import { EMBED_CSP, PAGE_CSP, DOWNLOAD_CSP, loaderJs } from '../field/estimator-embed.js';

const BODY_KEYS = new Set(['name', 'email', 'phone', 'address', 'material', 'pitch_band', 'stories', 'website', 'request_key', 'footprint', 'terms', 'sms', 'material_choice', 'show_measure', 'measure_request', 'rings', 'labels', '_csrf', 'structure_name', 'structure_pitch', 'structure_footprint', 'revise_buildings', 'building_version']);
const BODY_PATTERN = /^(q_\d|qa_[a-z_]{1,24})$/;

// The imagery proxy the estimator's public tiles ride on: the measure lane's own (same cache dir
// and cap as the app's), built lazily exactly as src/routes/measure.js builds its own.
let imageryProxyCache = null, imageryProxyKey = '';
function imageryProxy() {
  const key = `${measureRouteDeps.dir()}|${measureRouteDeps.capMb()}`;
  if (!imageryProxyCache || imageryProxyKey !== key) { imageryProxyCache = createImageryProxy({ fetch: (...a) => measureRouteDeps.fetch(...a), dir: measureRouteDeps.dir(), capMb: measureRouteDeps.capMb() }); imageryProxyKey = key; }
  return imageryProxyCache;
}

export default async function estimatorRoutes(app) {
  const slow = async (req, reply, key, limit, seconds = 900, perIp = true) => {
    if (await consumeRateLimit(perIp ? `${key}:${req.ip}` : key, { limit, seconds })) return false;
    reply.code(429).header('Retry-After', String(seconds)).send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  const headers = (reply, embed = false) => reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', embed ? EMBED_CSP : PAGE_CSP);
  const gone = (req, reply, embed = false) => {
    reply.code(404);
    headers(reply, embed);
    if (wantsJson(req)) return { error: 'not_found', message: 'This page is not available.' };
    return reply.view('public/share-missing.ejs', { title: 'Not available', what: 'estimate page' }, { layout: 'layout-public.ejs' });
  };
  const page = async (reply, est, extra = {}) => {
    const key = extra.requestKey || crypto.randomUUID();
    if (!extra.result && !extra.error && !extra.chosenDone) await logEvent(est, 'opened', key);
    return pageView(reply, est, { ...extra, requestKey: key });
  };
  const pageView = async (reply, est, extra = {}) => reply.view('public/estimate.ejs', {
    title: 'Get your roof estimate', brand: await publicBrandOf(est), crrWarranty: est.crrWarranty, materials: MATERIALS, bands: BANDS, questions: est.questions,
    requestKey: crypto.randomUUID(), error: null, result: null, chosenDone: null, values: {}, embed: false,
    // R5b (261): the owner's optional look and blocks. A failure here never costs the homeowner the form.
    owner: !!(est.materials && est.materials.length), flow: est.flow, bandLabels: BAND_LABEL, bandKeys: BAND_KEYS, typedQuestions: (est.flow?.question_set || []).map((x) => ({ ...QUESTIONS.find((qq) => qq.key === x.key), required: x.required })),
    pitchChoices: publicPitchChoices((est.materials || []).some((m) => m.flat_low_cents != null && m.flat_high_cents != null)),
    catalog: (est.materials && est.materials.length ? est.materials : Object.keys(MATERIALS).map((k) => ({ name: MATERIALS[k], description: '' }))).map((m) => ({ name: m.name, description: m.description || '' })),
    blocks: await blocksFor(est, { embed: !!extra.embed }).catch(() => ({ style: '', team: null, booking: null, reviews: null, showcase: null })),
    printCss: printSuppressionCss(!!est.flow?.no_print, est.flow?.print_text || ''),
    ...extra,
  }, { layout: 'layout-public.ejs' });
  const htmlResult = (token, r, embed = false) => {
    const shown = formatEstimatorView(r, money, { includeRequestKeyWhenUnpriced: true });
    if (r.request_key) {
      // From the embed, stay on embed routes. Those answers can be framed. The full-page routes cannot.
      const root = embed ? `/estimate/${token}/embed` : `/estimate/${token}`;
      shown.manual_path = `${root}/manual?request_key=${encodeURIComponent(r.request_key)}`;
      // In the embed the document runs no scripts, so the tracer opens as the full page in a new tab
      // (the sandbox's popups escape it, like the terms and financing links); in the full page it is
      // the manual step itself.
      shown.trace_path = embed ? `/estimate/${token}/manual?request_key=${encodeURIComponent(r.request_key)}#est-draw-form` : `${shown.manual_path}#est-draw-form`;
      shown.trace_external = embed;
      shown.auto_path = `${shown.manual_path}#est-buildings`;
      // Documents unlock only when the contact on file has both an email and a phone number.
      if (r.docs_ready !== false) shown.pdf_path = `${root}/pdf?request_key=${encodeURIComponent(r.request_key)}`;
      shown.docs_ready = r.docs_ready;
      shown.human_requested = !!r.human_requested;
    }
    if (r.measured) shown.measured = { sqft: r.measured.sqft, squares: r.measured.squares, source: r.measured.source };
    return shown;
  };
  const view = (r) => formatEstimatorView(r, money);

  const getPage = (embed) => async (req, reply) => {
    if (await slow(req, reply, 'estimate-view', 300)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    if (wantsJson(req)) return { title: 'Get your roof estimate', questions: est.questions };
    const shown = await page(reply, est, { embed });
    return shown;
  };

  const postPage = (embed) => async (req, reply) => {
    const json = wantsJson(req) || req.headers['content-type']?.includes('application/json');
    // 20 submissions per address per 15 minutes on this link, and 60 an hour on the link overall (a bot behind many addresses).
    if (await slow(req, reply, `estimate-post${embed ? '-embed' : ''}:${String(req.params.token || '').slice(0, 12)}`, 20)) return reply;
    if (req.body && req.body.material_choice !== undefined) return choosePage(embed)(req, reply);
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    if (await slow(req, reply, `estimate-link:${est.id}`, 60, 3600, false)) return reply;
    headers(reply, embed);
    const body = { ...(req.body || {}) };
    delete body._csrf;
    if (json) for (const k of Object.keys(body)) if (!BODY_KEYS.has(k) && !BODY_PATTERN.test(k)) return reply.code(400).send({ error: 'Unexpected field' });
    try {
      if (body.revise_buildings === '1') {
        const r = await reviseBuildings(est, body);
        return json ? view(r) : page(reply, est, { result: htmlResult(req.params.token, r, embed), embed });
      }
      if (body.show_measure) {
        const r = await reviewEstimate(est, body.request_key);
        if (json) return view(r);
        return page(reply, est, { result: htmlResult(req.params.token, r, embed), embed });
      }
      if (body.measure_request === '1') {
        await requestHumanMeasure(est, body);
        const r = await reviewEstimate(est, body.request_key);
        if (json) return view(r);
        return page(reply, est, { result: htmlResult(req.params.token, r, embed), embed });
      }
      // Lead Tracking (migration 530): the landing context for source classification — UTM from the
      // address bar or the form, plus the referring site. Read only; the submission is unchanged.
      const landing = { referrer: req.headers?.referer || '', utmSource: body.utm_source || req.query?.utm_source || '', utmMedium: body.utm_medium || req.query?.utm_medium || '', utmCampaign: body.utm_campaign || req.query?.utm_campaign || '' };
      const r = await submitEstimate(est, body, { landing });
      if (json) return view(r);
      return page(reply, est, { result: htmlResult(req.params.token, r, embed), embed });
    } catch (error) {
      if (error.crm) {
        reply.code(error.statusCode);
        if (json) return { error: error.message };
        if (body.revise_buildings === '1') {
          const current = await reviewEstimate(est, body.request_key).catch(() => null);
          if (current) return page(reply, est, { error: error.message, result: htmlResult(req.params.token, current, embed), embed });
        }
        const values = Object.fromEntries(Object.entries(body).filter(([k]) => BODY_KEYS.has(k) || BODY_PATTERN.test(k)));
        return page(reply, est, { error: error.message, values, requestKey: crypto.randomUUID(), embed });
      }
      req.log.error({ err: error }, 'estimator submit failed');
      // Never echo storage errors to an anonymous visitor.
      return reply.code(500).send({ error: 'server_error', message: 'Your request could not be saved. Please try again.' });
    }
  };

  // "Request a free proposal": the card the homeowner picked. Same limits as the form; JSON or a plain form post.
  const choosePage = (embed) => async (req, reply) => {
    const json = wantsJson(req) || req.headers['content-type']?.includes('application/json');
    if (await slow(req, reply, `estimate-choose${embed ? '-embed' : ''}:${String(req.params.token || '').slice(0, 12)}`, 20)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    const body = req.body || {};
    try {
      const r = await chooseMaterial(est, { request_key: body.request_key, building_version: body.building_version, material: body.material_choice ?? body.material });
      if (json) return r;
      return page(reply, est, { chosenDone: r.material, embed });
    } catch (error) {
      if (!error.crm) throw error;
      reply.code(error.statusCode);
      return json ? { error: error.message } : page(reply, est, { error: error.message, embed });
    }
  };
  app.post('/estimate/:token/choose', choosePage(false));
  app.post('/estimate/:token/embed/choose', choosePage(true));
  // Address suggestions for the homeowner's address box (public/address-autocomplete.js). Unauthenticated, so: only a live link
  // answers (an unknown token is the same 404 as the page); 40 lookups per address per 15 minutes; and 300 an hour on the
  // link overall, whoever asks (the lookup can bill, so a bot behind many addresses still stops). No key leaves the server.
  // The embed page runs no scripts (its CSP), so there is no /embed/address.
  app.get('/estimate/:token/address', async (req, reply) => {
    reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    if (await slow(req, reply, 'estimate-address', 40)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return reply.code(404).send({ error: 'not_found' });
    if (!(await consumeRateLimit(`estimate-address-link:${est.id}`, { limit: 300, seconds: 3600 }))) return reply.code(429).header('Retry-After', '3600').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return answerSuggest(req.query?.q);
  });
  app.get('/estimate/:token', getPage(false));
  app.post('/estimate/:token', postPage(false));
  // The embed copy: the same page and the same limits. This route, /embed/manual and /embed/pdf may be framed. The full-page routes may not.
  app.get('/estimate/:token/embed', getPage(true));
  app.post('/estimate/:token/embed', postPage(true));
  // The loader script for the owner's website: builds the sandboxed iframe from its data-token. No data of ours inside.
  const pdfPage = (embed) => async (req, reply) => {
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    if (embed) reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', DOWNLOAD_CSP);
    else headers(reply, false);
    try {
      const r = await reviewEstimate(est, req.query.request_key);
      if (r.docs_ready === false) return reply.code(403).send({ error: 'contact_required', message: 'To receive your documents, we need your email and phone number on file.' });
      const bytes = await estimatorPdf({
        business: await publicBrandOf(est),
        priceText: r.price ? `Range ${money(r.price.low_cents)} to ${money(r.price.high_cents)}. This is not a bid.` : '',
        measured: r.measured, crrWarranty: est.crrWarranty, buildings: r.results?.buildings,
        notice: est.flow?.notice_text || '',
      });
      return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="roof-estimate.pdf"').header('X-Content-Type-Options', 'nosniff').send(bytes);
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  };
  // Manual mode is a normal navigation of the same frame (the link has no target). The embed copy uses EMBED_CSP so a
  // site that frames the form can also frame this step. It does not navigate the top window.
  const manualPage = (embed) => async (req, reply) => {
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    const requestKey = String((req.body && req.body.request_key) || req.query.request_key || '');
    // RX-w7-14: the structures the footprint source found for this property, drawn over the same aerial.
    const structures = requestKey ? await structuresForSubmission(est, requestKey).catch(() => null) : null;
    const root = embed ? `/estimate/${req.params.token}/embed` : `/estimate/${req.params.token}`;
    const view = {
      title: 'Adjust your roof', brand: await publicBrandOf(est), crrWarranty: est.crrWarranty, requestKey, manualLabel: MANUAL_LABEL, embed,
      aerial: requestKey ? `/estimate/${req.params.token}/aerial?request_key=${encodeURIComponent(requestKey)}` : '',
      drawCenter: structures && structures.center ? structures.center : null,
      bandLabels: BAND_LABEL,
      structures, structuresPath: `${root}/structures`,
    };
    // The map editor (RankHub's own measure map) runs only where scripts run: the full page. Its
    // data mirrors the app page's own view model (imagery descriptor, centre on the job pin, the
    // measure lane's limits/labels/keys), with the imagery tiles pointed at the estimator's public
    // tile route — bound to tiles near this submission's pin — and the transport pointed at the
    // estimator's map route. A measure the homeowner already saved reopens adopted, and an
    // autosaved draft comes back with it, exactly as in the app. In the embed (no scripts by
    // design) the page offers the same editor as a full page in a new tab.
    if (view.drawCenter && !embed) {
      const src = sourceFor(view.drawCenter.lng, view.drawCenter.lat);
      const current = await mapCurrent(est, requestKey).catch(() => null);
      const draft = await mapDraftFor(est, requestKey).catch(() => null);
      view.mapEditor = {
        data: {
          project: '', job: { id: 0 },
          measure: current?.measure || { id: requestKey, revision: 1, facets: [], edges: [] },
          read_only: false,
          imagery: { tiles: `/estimate/${req.params.token}/tiles/{z}/{x}/{y}?request_key=${encodeURIComponent(requestKey)}&s=${src ? src.key : 'none'}`, tileSize: 256, attribution: src ? src.attribution : NO_SOURCE_ATTRIBUTION, min_z: MIN_Z, max_z: src ? src.maxZ : MAX_Z, id: src ? src.id : null, lidar: !!(src && src.lidar) },
          center: { lng: view.drawCenter.lng, lat: view.drawCenter.lat, zoom: 20, notice: null },
          limits: { pitch_min: PITCH_MIN, pitch_max: PITCH_MAX, snap_ft: SNAP_FT },
          measure_keys: MEASURE_KEYS, edge_types: EDGE_TYPES, sloped_edges: SLOPED_EDGES, labels: TOTAL_LABEL, edge_labels: EDGE_LABEL,
          draft, pitch: current?.pitch || null, start_tool: 'polygon',
          request_key: requestKey, map_url: `${root}/map`, poll_url: `${root}/map`, result_url: root,
        },
      };
    }
    if (view.drawCenter && embed) view.tracerUrl = `/estimate/${req.params.token}/manual?request_key=${encodeURIComponent(requestKey)}#est-draw-form`;
    try {
      const reviewed = req.method === 'POST' ? await manualEstimate(est, req.body || {}) : null;
      return reply.view('public/estimate-manual.ejs', {
        ...view, result: reviewed ? htmlResult(req.params.token, reviewed, embed) : null, error: null,
      }, { layout: 'layout-public.ejs' });
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).view('public/estimate-manual.ejs', {
        ...view, result: null, error: error.message,
      }, { layout: 'layout-public.ejs' });
    }
  };
  // v3 (Dec 15, 2026): the extensionless path is the canonical one. Behind the production LiteSpeed proxy the
  // .jpg path arrives with its query string stripped (structures/pdf/manual read the same ?request_key= fine),
  // so submissionOf saw no request_key and every photo 404'd. The .jpg route stays registered for old links.
  const aerialGet = async (req, reply) => {
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply);
    const buf = await aerialJpeg(est, req.query.request_key).catch((e) => { console.error(`[estimator-aerial] route error: ${String((e && e.message) || e || 'error').replace(/\s+/g, ' ').slice(0, 120)}`); return null; });
    if (!buf) return reply.code(404).send({ error: 'not_found', message: 'No aerial image for this estimate yet.' });
    return reply.type('image/jpeg').header('Cache-Control', 'private, no-store').send(buf);
  };
  app.get('/estimate/:token/aerial', aerialGet);
  app.get('/estimate/:token/aerial.jpg', aerialGet);
  app.get('/estimate/:token/pdf', pdfPage(false));
  app.get('/estimate/:token/embed/pdf', pdfPage(true));
  // RX-w7-14: step 2 — the structures on the property (footprint source, cached per property). GET is the
  // JSON the page's data comes from; POST saves the homeowner's pick as the measure and reprices. Same
  // limits and the same unknown-token 404 as the rest of the estimator.
  const structuresGet = async (req, reply) => {
    if (await slow(req, reply, 'estimate-structures', 60)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply);
    headers(reply);
    try {
      const found = await structuresForSubmission(est, req.query.request_key);
      return { structures: found.structures.map((s) => ({ label: s.label, sqft: s.sqft, points: s.points })), source: found.source, attribution: found.attribution || '' };
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  };
  const structuresPost = (embed) => async (req, reply) => {
    const json = wantsJson(req) || req.headers['content-type']?.includes('application/json');
    if (await slow(req, reply, `estimate-structures-post:${String(req.params.token || '').slice(0, 12)}`, 20)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    const body = req.body || {};
    try {
      const r = await chooseStructures(est, { request_key: body.request_key, labels: body.labels, pitch_band: body.pitch_band });
      if (json) return view(r);
      return page(reply, est, { result: htmlResult(req.params.token, r, embed), embed });
    } catch (error) {
      if (!error.crm) throw error;
      reply.code(error.statusCode);
      return json ? { error: error.message } : page(reply, est, { error: error.message, values: {}, requestKey: crypto.randomUUID(), embed });
    }
  };
  app.get('/estimate/:token/structures', structuresGet);
  app.post('/estimate/:token/structures', structuresPost(false));
  app.post('/estimate/:token/embed/structures', structuresPost(true));
  app.get('/estimate/:token/manual', manualPage(false));
  app.post('/estimate/:token/manual', manualPage(false));
  app.get('/estimate/:token/embed/manual', manualPage(true));
  app.post('/estimate/:token/embed/manual', manualPage(true));
  // The parity tracer's save: the app editor's own payload (scale points, pixel facets, edge types)
  // posted as JSON; the answer is the server's recomputed totals, like the in-app image save.
  const tracePost = (embed) => async (req, reply) => {
    if (await slow(req, reply, `estimate-trace:${String(req.params.token || '').slice(0, 12)}`, 20)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    try {
      const r = await traceSave(est, req.body || {});
      return { ok: true, result: { revision: r.trace.revision, totals: r.trace.totals, measured: r.measured } };
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  };
  app.post('/estimate/:token/trace', tracePost(false));
  app.post('/estimate/:token/embed/trace', tracePost(true));
  // The map editor's transport: one action route in the app editor's own shape (save / draft /
  // discard-draft / request-pitch), its LiDAR poll on the same path, and the imagery tiles. The
  // tiles are the measure lane's own proxy, bound to this submission: only tiles whose centre
  // falls within ~600 m of the lead's job pin are served, so the public route cannot be walked
  // across the state — it answers the roof the homeowner is measuring, nothing else.
  const mapPost = (embed) => async (req, reply) => {
    if (await slow(req, reply, `estimate-map:${String(req.params.token || '').slice(0, 12)}`, 240)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    const body = req.body || {};
    try {
      if (body.action === 'save') { const { review, ...row } = await mapSave(est, body); return { ok: true, result: row }; }
      if (body.action === 'draft') return { ok: true, result: await mapDraftSave(est, body) };
      if (body.action === 'discard-draft') return { ok: true, result: await mapDraftDiscard(est, body) };
      if (body.action === 'request-pitch') return { ok: true, result: await mapPitchRequest(est, body) };
      return reply.code(400).send({ error: 'unknown_action', message: 'That map action is not available.' });
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  };
  app.post('/estimate/:token/map', mapPost(false));
  app.post('/estimate/:token/embed/map', mapPost(true));
  const mapPoll = (embed) => async (req, reply) => {
    if (await slow(req, reply, `estimate-map-poll:${String(req.params.token || '').slice(0, 12)}`, 240)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply, embed);
    headers(reply, embed);
    try {
      const cur = await mapCurrent(est, req.query.request_key);
      return { extra: { pitch: cur.pitch, measure: cur.measure } };
    } catch (error) {
      if (!error.crm) throw error;
      return reply.code(error.statusCode).send({ error: error.message });
    }
  };
  app.get('/estimate/:token/map', mapPoll(false));
  app.get('/estimate/:token/embed/map', mapPoll(true));
  const tilesGet = async (req, reply) => {
    if (await slow(req, reply, 'estimate-tiles', 1200)) return reply;
    const est = await estimatorByToken(req.params.token);
    if (!est) return gone(req, reply);
    const pin = await submissionPin(est, req.query.request_key);
    if (!pin) return reply.code(404).send({ error: 'not_found', message: 'No map for this estimate yet.' });
    const z = Number(req.params.z), x = Number(req.params.x), y = Number(req.params.y);
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 24) return reply.code(400).send({ error: 'bad_tile' });
    const n = 2 ** z;
    const lng = ((x + 0.5) / n) * 360 - 180;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180 / Math.PI;
    const dx = (lng - pin.lng) * 111320 * Math.cos(pin.lat * Math.PI / 180);
    const dy = (lat - pin.lat) * 110540;
    if (Math.hypot(dx, dy) > 600) return reply.code(404).send({ error: 'not_found', message: 'That map tile is not part of this estimate.' });
    const out = await imageryProxy().tile(z, x, y);
    reply.code(out.status);
    for (const [k, v] of Object.entries(out.headers || {})) reply.header(k, v);
    return reply.send(out.body);
  };
  // The extensionless path is the canonical one, for the aerial's reason (v3 above): behind the
  // production LiteSpeed proxy the .jpg path arrives with its query string stripped, so the tile
  // route would see no request_key and refuse every tile. The .jpg route stays for symmetry.
  app.get('/estimate/:token/tiles/:z/:x/:y', tilesGet);
  app.get('/estimate/:token/tiles/:z/:x/:y.jpg', tilesGet);
  app.get('/widgets/estimate.js', async (req, reply) => {
    if (await slow(req, reply, 'estimate-loader', 600)) return reply;
    return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff').send(loaderJs());
  });
}
