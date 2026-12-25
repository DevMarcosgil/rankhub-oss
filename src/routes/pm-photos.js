// src/routes/pm-photos.js — the byte routes behind Listing photos (/pm/listing-photos, 2026-11-01). The page itself is the
// tool pm/listing-photos (src/tools/pm-photos.js); these routes carry what a page cannot: the edited images, the original,
// the live queue (JSON for the poller), the upload (streamed through to lux-photo, never stored here) and the delivery zip.
// The browser only ever talks to RankHub, so it never sees the lux-photo host or its admin key.
// Gate on every route: signed in (security hook), Property Management on, the owner (internal) workspace, owner or admin
// (src/realty/lux-photos.js accessProblem), and the service configured. A 409 from deliver is passed on as is: RankHub never
// changes a listing's disclose setting and never builds a zip of its own.
import crypto from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { can, wantsJson } from '../security.js';
import { createLuxClient, luxSettings, LuxError, NOT_CONNECTED } from '../realty/lux-client.js';
import {
  LUX_CAPS, LUX_EXTENSIONS, FILE_KINDS, SETS, validId, validVersion, extOf, originalType, plainSize, headerFilename,
  queueView, accessProblem, encodeNotice, pageUrl, zipName,
} from '../realty/lux-photos.js';

const ROUTE = { config: { permission: 'admin' } };
const drain = (req) => { try { if (req.raw && !req.raw.readableEnded && !req.raw.destroyed) req.raw.resume(); } catch { /* closed */ } };
// The person's own mistakes keep their 4xx (400 empty drop, 413, 415, 422); an upstream key problem is our 502, never their 401.
const httpStatus = (e) => (['invalid', 'too_large', 'unsupported'].includes(e.code) && e.status >= 400 && e.status < 500 ? e.status : null) || ({ not_configured: 503, unauthorized: 502, not_found: 404, blocked: 409, too_large: 413, unsupported: 415, invalid: 422 }[e.code] || 502);
const friendly = (code, message, status) => new LuxError(code, message, { status });

export default async function pmPhotosRoutes(app, opts = {}) {
  const settings = opts.settings || (() => luxSettings());
  const isAdmin = opts.isAdmin || ((auth) => can(auth, 'admin'));
  const caps = opts.caps || LUX_CAPS;

  async function gate(req, reply) {
    const problem = accessProblem({ plan: req.auth?.workspace?.plan, isAdmin: !!req.auth && isAdmin(req.auth), hasPm: !!req.apps?.has?.('pm') });
    if (!req.auth || problem) { drain(req); return reply.code(req.auth ? problem.status : 401).send({ error: req.auth ? 'forbidden' : 'authentication_required', message: req.auth ? problem.message : 'Sign in first.' }); }
    const s = settings();
    if (!s) { drain(req); return reply.code(503).send({ error: 'not_configured', message: NOT_CONNECTED }); }
    req.lux = createLuxClient(s, opts.clientOptions);
  }
  const fail = (reply, e) => {
    if (!(e instanceof LuxError)) throw e;
    req0log(reply, e);
    return reply.code(httpStatus(e)).send({ error: e.code, message: e.message, ...(e.problems?.length ? { problems: e.problems } : {}) });
  };
  // Only the code and status are logged: never a URL, a host, a header or the key.
  const req0log = (reply, e) => reply.request?.log?.warn?.({ lux: e.code, status: e.status }, 'lux-photo call failed');

  // ---------- images and files ----------
  app.get('/pm/listing-photos/file/:pid/:vid/:kind', { ...ROUTE, preHandler: gate }, async (req, reply) => {
    const { pid, vid, kind } = req.params;
    if (!validId(pid) || !validVersion(vid) || !Object.hasOwn(FILE_KINDS, kind)) return reply.code(404).send({ error: 'not_found', message: 'No such file.' });
    try {
      const { res } = await req.lux.file(pid, vid, kind);
      reply.header('Content-Type', FILE_KINDS[kind]).header('Cache-Control', 'private, max-age=86400');
      if (res.headers['content-length']) reply.header('Content-Length', res.headers['content-length']);
      if (kind === 'report' || kind === 'manifest') reply.header('Content-Disposition', `inline; filename="${kind}.json"`);
      return reply.send(res);
    } catch (e) { return fail(reply, e); }
  });

  app.get('/pm/listing-photos/original/:pid', { ...ROUTE, preHandler: gate }, async (req, reply) => {
    const { pid } = req.params;
    if (!validId(pid)) return reply.code(404).send({ error: 'not_found', message: 'No such photo.' });
    try {
      const { res } = await req.lux.original(pid);
      const m = /filename="?([^";]{1,200})"?/i.exec(String(res.headers['content-disposition'] || ''));
      const name = headerFilename(m ? m[1] : `photo-${pid}`).replace(/[^A-Za-z0-9._ -]+/g, '-');
      reply.header('Content-Type', originalType(name)).header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, max-age=86400');
      if (res.headers['content-length']) reply.header('Content-Length', res.headers['content-length']);
      return reply.send(res);
    } catch (e) { return fail(reply, e); }
  });

  // ---------- live queue (polled by public/pm-photos.js) ----------
  app.get('/pm/listing-photos/queue/:lid', { ...ROUTE, preHandler: gate }, async (req, reply) => {
    if (!validId(req.params.lid)) return reply.code(404).send({ error: 'not_found', message: 'No such listing.' });
    try { return queueView(await req.lux.queue(req.params.lid)); } catch (e) { return fail(reply, e); }
  });

  // ---------- upload: multipart streamed straight through, the caps checked on the way ----------
  app.post('/pm/listing-photos/upload/:lid', { config: { permission: 'admin', rawMultipart: true }, preHandler: gate }, async (req, reply) => {
    const lid = req.params.lid;
    if (!validId(lid)) { drain(req); return reply.code(404).send({ error: 'not_found', message: 'No such listing.' }); }
    if (typeof req.isMultipart !== 'function' || !req.isMultipart()) { drain(req); return reply.code(400).send({ error: 'invalid', message: 'Choose photos with the button, then press Send.' }); }
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > caps.maxBatchBytes + 2 * 1024 * 1024) {
      drain(req);
      return reply.code(413).send({ error: 'too_large', message: `This drop is ${plainSize(declared)}. One drop may be ${Math.round(caps.maxBatchBytes / 1048576)} MB at most; send the photos in two drops.` });
    }
    try {
      const out = await streamUpload(req, lid);
      const n = Array.isArray(out?.created) ? out.created.length : 0;
      return { created: n, message: n === 1 ? '1 photo sent to the photo editor. It waits in the queue below.' : `${n} photos sent to the photo editor. They wait in the queue below.` };
    } catch (e) { drain(req); return fail(reply, e); }
  });

  async function streamUpload(req, lid) {
    const boundary = `----RankHubLux${crypto.randomBytes(12).toString('hex')}`;
    const pass = new PassThrough();
    let upstream = null; let upstreamDown = null;
    let count = 0; let total = 0;
    const write = async (chunk) => {
      if (pass.write(chunk)) return;
      await Promise.race([once(pass, 'drain'), upstreamDown]);
    };
    try {
      for await (const part of req.parts({ limits: { files: caps.maxFiles + 1, fileSize: caps.maxFileBytes + 1, fields: 50, parts: caps.maxFiles + 60 } })) {
        if (part.type !== 'file') continue;
        count += 1;
        if (count > caps.maxFiles) throw friendly('too_large', `Send at most ${caps.maxFiles} photos at a time; split them into smaller drops.`, 413);
        if (!LUX_EXTENSIONS.includes(extOf(part.filename))) throw friendly('unsupported', `${headerFilename(part.filename)} is not a photo the editor reads. Use ${LUX_EXTENSIONS.map((x) => x.toUpperCase()).join(', ')}.`, 415);
        if (!upstream) {
          upstream = req.lux.upload(lid, `multipart/form-data; boundary=${boundary}`, pass);
          upstream.catch(() => {}); // awaited below; this only keeps an early failure from being an unhandled rejection
          upstreamDown = upstream.then(() => new Promise(() => {}), (e) => { throw e; });
          upstreamDown.catch(() => {});
        }
        const type = String(part.mimetype || 'application/octet-stream').replace(/[\r\n"]/g, '');
        await write(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${headerFilename(part.filename)}"\r\nContent-Type: ${type}\r\n\r\n`));
        let size = 0;
        for await (const chunk of part.file) {
          size += chunk.length; total += chunk.length;
          if (size > caps.maxFileBytes) throw friendly('too_large', `${headerFilename(part.filename)} is over ${Math.round(caps.maxFileBytes / 1048576)} MB. Each photo must be smaller.`, 413);
          if (total > caps.maxBatchBytes) throw friendly('too_large', `These photos add up to more than ${Math.round(caps.maxBatchBytes / 1048576)} MB. Send them in two drops.`, 413);
          await write(chunk);
        }
        if (size === 0) throw friendly('invalid', `${headerFilename(part.filename)} is empty. Choose it again.`, 422);
        await write(Buffer.from('\r\n'));
      }
    } catch (e) {
      pass.destroy(new Error('aborted')); // lux never sees a complete body, so it stores nothing from this drop
      if (e instanceof LuxError) throw e;
      throw friendly('invalid', 'The upload could not be read. Choose the photos again and press Send.', 400);
    }
    if (!upstream) throw friendly('invalid', 'Choose at least one photo.', 400);
    pass.end(Buffer.from(`--${boundary}--\r\n`));
    return upstream;
  }

  // ---------- delivery zip, or the photo service's reasons it will not deliver ----------
  app.get('/pm/listing-photos/deliver/:lid/:set', { ...ROUTE, preHandler: gate }, async (req, reply) => {
    const { lid, set } = req.params;
    if (!validId(lid) || !Object.hasOwn(SETS, set)) return reply.code(404).send({ error: 'not_found', message: 'No such delivery set.' });
    const back = (notice) => pageUrl({ project: req.query?.project, listing: lid, view: 'deliver', set, notice: encodeNotice(notice) });
    try {
      const { res } = await req.lux.deliver(lid, set);
      reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${zipName(res.headers['content-disposition'], `${lid}-${set}`)}"`).header('Cache-Control', 'private, no-store');
      if (res.headers['content-length']) reply.header('Content-Length', res.headers['content-length']);
      return reply.send(res);
    } catch (e) {
      if (!(e instanceof LuxError)) throw e;
      req0log(reply, e);
      if (wantsJson(req)) return reply.code(httpStatus(e)).send({ error: e.code, message: e.message, problems: e.problems || [] });
      return reply.redirect(e.code === 'blocked' ? back({ problems: e.problems, message: e.message }) : back({ message: e.message }), 303);
    }
  });
}
