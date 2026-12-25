// Public testimonial collector (GHL parity wave 2, lane 18; REA-004): /q/<token> asks a customer for a link to their video or a
// few written lines. Entries wait as "pending" until the owner approves them. Rate limited per IP; a hidden field catches bots.
// Recording or uploading a video file on the page is not built; a customer shares a link (https only).
import crypto from 'node:crypto';
import * as rai from '../crm/review-ai.js';
import { config } from '../config.js';
import { consumeRateLimit, wantsJson } from '../security.js';

export default async function testimonialRoutes(app) {
  // D-A5-063 (Batch S): the recorder/upload/consent parts of the page exist only with CRM_TESTIMONIALS on.
  const view = (reply, data) => reply.view('public/testimonial.ejs', { title: data.collector?.title || 'Share your story', error: null, done: false, values: {}, recorder: !!config.crm?.testimonials, ...data }, { layout: 'layout-public.ejs' });
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  app.get('/q/:token', async (req, reply) => {
    const c = await rai.publicCollector(req.params.token);
    if (!c) { reply.code(404); return wantsJson(req) ? { error: 'This page is unavailable' } : view(reply, { collector: null }); }
    if (await limited(req, reply, `testimonial-view:${c.id}`, 120)) return reply;
    if (wantsJson(req)) return { title: c.title, prompt: c.prompt };
    return view(reply, { collector: c, requestKey: crypto.randomUUID() });
  });
  app.post('/q/:token', async (req, reply) => {
    const c = await rai.publicCollector(req.params.token);
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    if (!c) return reply.code(404).send({ error: 'This page is unavailable' });
    if (await limited(req, reply, `testimonial:${c.id}`, 10)) return reply;
    const b = req.body || {};
    if (b.website) return json ? { received: true } : view(reply, { collector: c, done: true }); // bots: accept, store nothing
    try {
      const r = await rai.submitTestimonial(c, { name: b.name, email: b.email, video_url: b.video_url, story: b.story, request_key: b.request_key, media_id: b.media_id ? Number(b.media_id) : null, consent: b.consent === '1' || b.consent === true });
      return json ? r : view(reply, { collector: c, done: true });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'testimonial submit failed'); return reply.code(500).send({ error: 'server_error', message: 'Your story could not be saved. Please try again.' }); }
      reply.code(e.statusCode);
      return json ? { error: e.message } : view(reply, { collector: c, error: e.message, values: { name: b.name, email: b.email, video_url: b.video_url, story: b.story }, requestKey: crypto.randomUUID() });
    }
  });
  // D-A5-063 (Batch S): the recorded/uploaded video lands in the project's media library as a client upload
  // (video types only, the library's own byte cap), and the submission references it by id. Nothing is sent.
  app.post('/q/:token/upload', async (req, reply) => {
    if (!config.crm?.testimonials) { reply.code(404); return { error: 'This page is unavailable' }; }
    const c = await rai.publicCollector(req.params.token);
    if (!c) { reply.code(404); return { error: 'This page is unavailable' }; }
    if (await limited(req, reply, `testimonial-upload:${c.id}`, 10)) return reply;
    const { saveUpload } = await import('../crm/media-library.js');
    let saved = null;
    try {
      for await (const part of req.parts()) {
        if (part.type !== 'file') continue;
        const buffer = await part.toBuffer();
        saved = await saveUpload({ workspaceId: c.workspace_id, projectId: c.project_id, userId: null }, { filename: part.filename || 'testimonial.webm', buffer, source: 'client' });
        if (saved.kind !== 'video') { reply.code(400); return { error: 'Please upload a video file' }; }
        break;
      }
    } catch (e) {
      reply.code(e.statusCode || 400);
      return { error: e.message || 'Upload failed' };
    }
    if (!saved) { reply.code(400); return { error: 'No file was received' }; }
    return { id: saved.id };
  });
}
