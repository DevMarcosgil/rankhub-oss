// W6.3 routes for contracts sent for signature.
//   GET  /ct/<token>                      the signer's page (public, rate limited). One contract only: the one the link opens.
//   POST /ct/<token>                      sign (drawn or typed, as the contract allows), public, rate limited harder; then the sender's redirect, if set
//   POST /ct/<token>/decline              the signer declines with one reason (W6.4 D-A1-136), public, rate limited like signing
//   GET  /ct/<token>/file/<id>            a file attached to THAT contract, as a download (never inline)
//   GET  /ct/<token>/contract.pdf         the contract the signer is looking at (while the link is open, and after it is signed)
//   GET  /ct/<token>/certificate.pdf      the completion certificate, once signed
//   GET  /crm/contract-files/<id>         staff download (documents.view), workspace and project checked
//   POST /crm/contract-files              staff upload (multipart: file + template_id or contract_id); a template needs an owner or admin
// A link that is unknown, malformed, turned off or expired shows one page that says it does not work and nothing else: never which part was
// wrong, never the contract's title.
import { ownedProject } from '../connections.js';
import { can as fieldCan } from '../field/team.js';
import { consumeRateLimit, wantsJson, can as authCan } from '../security.js';
import * as cw from '../crm/contract-w63.js';
import * as contracts from '../crm/contracts.js';

const CODES = { signed: 409, void: 410, revoked: 410, expired: 410, declined: 410 };
const NO_STORE = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };

export default async function contractSignW63Routes(app) {
  const view = (reply, data) => { for (const [k, v] of Object.entries(NO_STORE)) reply.header(k, v); return reply.view('public/contract-sign.ejs', { customerDoc: true, title: data.contract?.title && data.state === 'ok' ? `Sign ${data.contract.title}` : 'Signing link', error: null, done: null, state: 'invalid', token: '', files: [], contract: null, business: '', values: {}, declineReasons: Object.entries(cw.DECLINE_LABELS), ...data }, { layout: 'layout-public.ejs' }); };
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    return true;
  };

  app.get('/ct/:token', async (req, reply) => {
    if (await limited(req, reply, 'ct-view', 120)) return reply;
    const data = await cw.publicView(req.params.token);
    if (!data) { reply.code(404); return wantsJson(req) ? { error: 'Signing link unavailable' } : view(reply, { state: 'invalid' }); }
    if (CODES[data.state]) reply.code(CODES[data.state]);
    if (wantsJson(req)) return { state: data.state, ...(data.state === 'ok' || data.state === 'signed' ? { title: data.contract.title, sign_modes: data.contract.sign_modes, expires_on: data.contract.expires_on } : {}), ...(data.signer && !data.signer.missing ? { signer: { number: data.signer.number, of: data.signer.of, status: data.signer.status, turn: data.signer.turn } } : {}) }; // lane A D-A1-144
    if (data.state !== 'ok' && data.state !== 'signed') return view(reply, { state: data.state === 'void' ? 'void' : data.state });
    return view(reply, data);
  });

  app.post('/ct/:token', async (req, reply) => {
    if (await limited(req, reply, 'ct-sign', 20)) return reply;
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    const f = await cw.findLink(req.params.token);
    if (!f) { reply.code(404); return json ? { error: 'Signing link unavailable' } : view(reply, { state: 'invalid' }); }
    const b = req.body || {};
    try {
      const out = await cw.signPublic(req.params.token, { typed_name: b.typed_name, agree: b.agree, png: b.png, signer_email: b.signer_email }, { ip: req.ip, userAgent: req.headers['user-agent'] || '' });
      if (json) return { signed: true, signed_at: out.signed_at, ...(out.redirect_url ? { redirect_url: out.redirect_url } : {}), ...(out.signer_status ? { contract_status: out.status } : {}), ...(out.pay_path ? { pay_path: out.pay_path } : {}) }; // lane A: a signer's part (D-A1-144), pay now (GHL-195)
      if (out.pay_path) return reply.redirect(out.pay_path, 303); // lane A GHL-195 (flag contractPayNow): straight to the contract's invoice to pay it
      if (out.redirect_url) return reply.redirect(out.redirect_url, 303); // W6.4 D-A1-147: the sender's own page after signing
      const data = await cw.publicView(req.params.token, { count: false });
      return view(reply, { ...data, done: { name: String(b.typed_name || '').trim(), sha256: out.doc_sha256 } });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public contract signing failed'); return reply.code(500).send({ error: 'server_error', message: 'Your signature could not be saved. Please try again.' }); }
      reply.code(e.statusCode || 400);
      if (json) return { error: e.message };
      const data = await cw.publicView(req.params.token, { count: false });
      return view(reply, data && (data.state === 'ok' || data.state === 'signed') ? { ...data, error: e.message, values: { typed_name: String(b.typed_name || '').slice(0, 120), signer_email: String(b.signer_email || '').slice(0, 190) } } : { state: data?.state || 'invalid' });
    }
  });

  app.post('/ct/:token/decline', async (req, reply) => {
    if (await limited(req, reply, 'ct-sign', 20)) return reply;
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    const f = await cw.findLink(req.params.token);
    if (!f) { reply.code(404); return json ? { error: 'Signing link unavailable' } : view(reply, { state: 'invalid' }); }
    const b = req.body || {};
    try {
      await cw.declinePublic(req.params.token, { reason: b.reason });
      if (json) return { declined: true };
      const data = await cw.publicView(req.params.token, { count: false });
      return view(reply, data || { state: 'declined' });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public contract decline failed'); return reply.code(500).send({ error: 'server_error', message: 'Your answer could not be saved. Please try again.' }); }
      reply.code(e.statusCode || 400);
      if (json) return { error: e.message };
      const data = await cw.publicView(req.params.token, { count: false });
      return view(reply, data && data.state === 'ok' ? { ...data, error: e.message } : { state: data?.state || 'invalid' });
    }
  });

  const open = async (req, reply, signedOnly) => {
    if (await limited(req, reply, 'ct-view', 120)) return null;
    const f = await cw.findLink(req.params.token);
    if (!f) { reply.code(404).send({ error: 'not_found' }); return null; }
    if (signedOnly ? f.state !== 'signed' : !['ok', 'signed'].includes(f.state)) { reply.code(CODES[f.state] || 404).send({ error: 'unavailable' }); return null; }
    return f;
  };
  const scopeOfContract = (k) => ({ workspaceId: k.workspace_id, projectId: k.project_id, userId: null });
  app.get('/ct/:token/file/:id', async (req, reply) => {
    const f = await open(req, reply, false); if (!f) return reply;
    const file = await cw.publicFile(f.contract, req.params.id);
    if (!file) return reply.code(404).send({ error: 'not_found' });
    for (const [k, v] of Object.entries(cw.downloadHeaders({ ...file }, { inline: false }))) reply.header(k, v);
    return reply.send(file.buffer);
  });
  const pdf = (which) => async (req, reply) => {
    const f = await open(req, reply, which === 'certificate'); if (!f) return reply;
    const bytes = which === 'certificate' ? await contracts.certificateBytes(scopeOfContract(f.contract), f.contract.id) : await contracts.contractBytes(scopeOfContract(f.contract), f.contract);
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${which === 'certificate' ? 'Certificate' : 'Contract'}-${Number(f.contract.id)}.pdf"`).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(bytes);
  };
  app.get('/ct/:token/contract.pdf', pdf('contract'));
  app.get('/ct/:token/certificate.pdf', pdf('certificate'));

  // ---- staff ----
  const staffScope = async (req, reply, need) => {
    if (!req.auth) { reply.code(401).send({ error: 'authentication_required' }); return null; }
    const projectId = Number(req.query?.project || req.body?.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) { reply.code(404).send({ error: 'Project not found' }); return null; }
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await fieldCan(scope, need))) { reply.code(403).send({ error: `This needs the "${need}" permission.` }); return null; }
    return scope;
  };
  const guard = (fn) => async (req, reply) => { try { return await fn(req, reply); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); } };
  app.get('/crm/contract-files/:id', guard(async (req, reply) => {
    const scope = await staffScope(req, reply, 'documents.view'); if (!scope) return reply;
    const file = await cw.readFile(scope, req.params.id);
    for (const [k, v] of Object.entries(cw.downloadHeaders({ ...file }, { inline: false }))) reply.header(k, v);
    return reply.send(file.buffer);
  }));
  app.post('/crm/contract-files', guard(async (req, reply) => {
    const scope = await staffScope(req, reply, 'documents.edit'); if (!scope) return reply;
    const b = req.body || {};
    if (b.template_id && !authCan(req.auth, 'admin')) return reply.code(403).send({ error: 'Only an owner or admin can attach files to a template.' });
    const out = await cw.addFile(scope, b);
    if (wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json')) return out;
    return reply.redirect(`/crm/contracts?project=${scope.projectId}&${out.owner_kind === 'template' ? `tab=templates&edit=${out.owner_id}` : `contract=${out.owner_id}`}&saved=add-contract-file`, 303);
  }));
}
