// src/routes/pm-tour-share.js — realty lane 248: the buyer tour's no-login page and PDF, and the staff PDF.
//   GET /share/tour/:token            the tour page (public; the /share/ prefix skips the login check, src/security.js)
//   GET /share/tour/:token/tour.pdf   the same tour as a PDF
//   GET /pm/tours/:id.pdf             the staff PDF of one tour (login, the Property Management app, properties.view)
// The token is 32 hex characters; only its sha256 is stored (src/pm/tours.js). An unknown, malformed or revoked token, and a
// canceled tour, answer one 404 page. Reads are limited per address like the other share pages. The request log masks the
// token (src/app.js redactUrl). Nothing here shows an amount, a phone or an email, and nothing is sent.
import { consumeRateLimit, wantsJson } from '../security.js';
import { ownedProject } from '../connections.js';
import { requireApp } from '../entitlements.js';
import * as team from '../field/team.js';
import { readTourByToken, bumpTourViews, readTour, publicTour } from '../pm/tours.js';
import { tourPdf } from '../pm/tour-pdf.js';
import { brandOf } from '../field/share-pages.js';
import { contentDisposition } from './proposals.js';

const fileName = (v) => `Tour-${String(v.tour_on || '').replace(/[^0-9-]/g, '')}-${String(v.buyer_name || 'buyer').replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}.pdf`;

export default async function pmTourSharePages(app) {
  const slow = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const headers = (reply) => reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  const gone = (req, reply) => {
    reply.code(404);
    headers(reply);
    if (wantsJson(req)) return { error: 'not_found', message: 'This tour link is not available.' };
    return reply.view('public/share-missing.ejs', { title: 'Not available', what: 'tour' }, { layout: 'layout-public.ejs' });
  };
  // The public view carries no ids: the link row's ids stay on the server.
  app.get('/share/tour/:token', async (req, reply) => {
    if (await slow(req, reply, 'pm-tour', 300)) return reply;
    const v = await readTourByToken(req.params.token);
    if (!v) return gone(req, reply);
    headers(reply);
    const { link_id, workspace_id, project_id, ...view } = v;
    if (wantsJson(req)) return view;
    await bumpTourViews(v);
    return reply.view('public/tour.ejs', { title: view.title, ...view, pdf_url: `/share/tour/${req.params.token}/tour.pdf` }, { layout: 'layout-public.ejs' });
  });
  app.get('/share/tour/:token/tour.pdf', async (req, reply) => {
    if (await slow(req, reply, 'pm-tour-pdf', 120)) return reply;
    const v = await readTourByToken(req.params.token);
    if (!v) return gone(req, reply);
    const { link_id, workspace_id, project_id, brand, ...view } = v;
    const bytes = await tourPdf(view, { brand });
    return headers(reply).header('Content-Type', 'application/pdf').header('Content-Disposition', contentDisposition('inline', fileName(view))).send(bytes);
  });

  app.get('/pm/tours/:id.pdf', { preHandler: [async (req, reply) => { if (!req.auth) return reply.code(401).send({ error: 'authentication_required' }); }, requireApp('pm')] }, async (req, reply) => {
    const id = Number(req.params.id);
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project || !Number.isInteger(id) || id <= 0) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await team.can(scope, 'properties.view'))) return reply.code(403).send(team.denied('properties.view', 'Buyer tours'));
    let tour;
    try { tour = await readTour(scope, id); } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
    const view = publicTour(tour);
    const bytes = await tourPdf(view, { brand: await brandOf(scope.workspaceId) });
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', contentDisposition('inline', fileName(view))).header('Cache-Control', 'private, no-store').send(bytes);
  });
}
