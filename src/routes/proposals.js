import { resolveQuoteChangeRequest } from '../field/portal-client-hub.js';
// src/routes/proposals.js — the customer's proposal page (/p/<token>), the change-order page (/c/<token>, Task 5) and the
// staff PDF downloads. /d/<token> (estimates, invoices) is untouched: a proposal shares crm_documents but has its own page.
// Nothing here sends anything: sending is the staff proposal page (RF-12, src/field/proposals.js deliverProposal). Rate limits mirror src/routes/documents.js.
import * as proposals from '../field/proposals.js';
import { saveQuoteFollowupPolicy } from '../field/quote-followup-policy.js';
import { documentBrand } from '../crm/doc-brand.js';
import * as orders from '../field/order.js';
import * as lists from '../field/proposal-lists.js'; // Roofr lane H: PDF snapshots
import * as templateStore from '../field/templates.js'; // L3 RX-w3-35: template editor autosave
import { consumeRateLimit, wantsJson } from '../security.js';
import { ownedProject } from '../connections.js';
import { can } from '../field/team.js';
import { autosaveJob } from '../field/job-autosave.js'; // L5 RX-w1-31: job page autosave
import { branding as workspaceBranding, brandCss } from '../field/settings.js'; // r11 BUG-026: logo + colour tokens on /p
import { readProjectBranding } from '../field/project-branding.js'; // per-project logo/colour wins over the workspace branding
import { one, q } from '../db.js';

const isJson = (req) => wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
// What the customer may see over JSON: never a cost, never a margin, never the internal _scope.
export const pub = (p) => ({
  id: p.id, number: p.number, status: p.status, expired: p.expired, can_sign: p.can_sign, chosen_option: p.chosen_option, hash: p.pdf_sha256,
  // Lane B RF-05: several options may be chosen when multi_select is on; upgrades are the customer-selectable add-ons of each option.
  product_specs: p.product_specs || [], chosen_product_specs: p.chosen_product_specs || [],
  multi_select: !!p.multi_select, chosen_options: p.chosen_options || [], chosen_upgrades: p.chosen_upgrades || {},
  signed_in_person: !!p.signed_in_person, expires_at: p.expires_at, sent_at: p.sent_at, viewed_at: p.viewed_at, signed_at: p.signed_at, declined_at: p.declined_at, show_qty: p.show_qty, show_unit_price: p.show_unit_price, show_line_subtotals: p.show_line_subtotals !== false, show_section_subtotals: p.show_section_subtotals !== false, has_report: !!p.has_report, photos: p.photos ?? null,
  options: p.options.map(o => ({ key: o.key, label: o.label, description: o.description, subtotal_cents: o.subtotal_cents, discount_cents: o.discount_cents, tax_rate_bp: o.tax_rate_bp ?? 0, tax_cents: o.tax_cents, adjustment_cents: o.adjustment_cents || 0, total_cents: o.total_cents, ready: !!o.ready, incomplete: o.incomplete || [],
    ...(o.section_groups ? { sections: o.section_groups.map(g => ({ name: g.name, subtotal_cents: p.show_section_subtotals === false ? null : g.subtotal_cents })) } : {}), // R5a #74
    lines: o.lines.filter(l => l.show !== false).map(l => ({ name: l.name, qty: l.qty, unit: l.unit, unit_price_cents: l.unit_price_cents, line_total_cents: p.show_line_subtotals === false ? null : l.line_total_cents })),
    upgrades: (o.upgrades || []).map(u => ({ id: u.id, name: u.name, description: u.description || '', price_cents: u.price_cents, default_on: !!u.default_on })) })),
  signer: p.signatures?.[0] ? { name: p.signatures[0].signer_name, signed_at: p.signatures[0].signed_at } : null,
  change_orders: (p.change_orders || []).map(c => ({ number: c.number, status: c.status, delta_cents: c.delta_cents, public_path: c.public_path })),
  contract: p.contract || null, // r11 BUG-019: signed total, signed change orders, contract value after them
  // r12 BQ-28: co-signer, every signer (audit trail per signer, names and times only), attached PDFs.
  cosigner: p.cosigner ? { name: p.cosigner.name } : null, partially_signed_at: p.partially_signed_at ?? null,
  rep_signature: p.rep_signature ? { text: p.rep_signature.text, company: p.rep_signature.company ?? (p.business?.name || null) } : null, // RX-w3-38: the company representative's typed signature, only when saved
  signers: (p.signatures || []).map(x => ({ name: x.signer_name, signed_at: x.signed_at })),
  attachments: (p.attachments || []).map(a => ({ n: a.n, filename: a.filename, pages: a.pages, path: `/p/${p.public_token}/attachments/${a.n}.pdf` })),
});
// r12 BQ-28 review: an uploaded attachment's name can hold any character (en dash, curly quotes, emoji). Node refuses a
// header value outside Latin-1 (HTTP 500), so the header carries an ASCII fallback filename plus the exact name as
// RFC 5987 filename*=UTF-8''<percent-encoded> (RFC 6266), which every current browser prefers.
const ASCII_LOOKALIKE = { '–': '-', '—': '-', '‐': '-', '‑': '-', '−': '-', '‘': "'", '’': "'", '‚': "'", '“': "'", '”': "'", '„': "'", '…': '...', ' ': ' ' };
// A proposal frozen with no company name shows the project's name (documentBrand's fallback), never "Your contractor".
async function withContractorName(p) {
  if (!p?._scope || p.business?.name) return p;
  const brand = await documentBrand({ workspace_id: p._scope.workspaceId, project_id: p._scope.projectId, contact_id: null, field_job_id: null, snapshot: null });
  return { ...p, business: { ...(p.business || {}), name: brand.name } };
}
export function contentDisposition(type, name, fallback = 'file.pdf') {
  const clean = String(name ?? '').toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '').replace(/[/\\]/g, '_').trim() || fallback;
  const ascii = clean.replace(/[‐-− ]/g, c => ASCII_LOOKALIKE[c] ?? c).normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^ -~]/gu, '_').replace(/["%]/g, '_').trim() || fallback;
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
const pdfReply = (reply, bytes, name) => reply.header('Content-Type', 'application/pdf').header('Content-Disposition', contentDisposition('inline', name)).send(bytes);
const limited = async (req, reply, key, limit) => { if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false; reply.code(429).send({ error: 'rate_limited' }); return true; };
// Public write handler: JSON in → JSON out; a plain form → 303 back to the page; CRM errors keep their status.
const act = (fn, back, render) => async (req, reply) => {
  if (await limited(req, reply, 'prop-act', 20)) return reply;
  try { const out = await fn(req); if (isJson(req)) return out; return reply.redirect(back(req), 303); }
  catch (e) {
    if (!e.crm) throw e;
    reply.code(e.statusCode);
    if (isJson(req)) return { error: e.message };
    return render(req, reply, e.message);
  }
};
// L3 (RX-w8-31): a signature taken while a member of the proposal's own workspace is signed in on this device is "in person".
const staffOnDevice = async (req) => { const ws = await proposals.proposalWorkspaceByToken(req.params.token); const staff = req.auth?.workspace?.id ?? null; return ws != null && staff != null && Number(staff) === ws; };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const signer = (req) => ({ ip: req.ip, user_agent: String(req.headers['user-agent'] || '').slice(0, 255) });

export default async function proposalRoutes(app) {
  const view = async (reply, p0, extra = {}) => {
    // Job location branding is read from the raw proposal first: withContractorName fills business.name,
    // and a filled business would make documentBrand treat the proposal as snapshotted and skip the
    // live location lookup for a draft.
    const locationBrand = p0?._scope ? await proposals.proposalBrand(p0._scope, p0).catch(() => null) : null;
    const p = await withContractorName(p0); let branding = null;
    if (p?._scope) {
      const proj = await one('SELECT brand_key FROM projects WHERE id=? AND workspace_id=?', [p._scope.projectId, p._scope.workspaceId]).catch(() => null);
      const pb = await readProjectBranding(q, p._scope.workspaceId, p._scope.projectId, proj?.brand_key || null).catch(() => null);
      branding = pb
        ? { logo: pb.logo, color: pb.color, css: brandCss(pb.color), source: pb.source, pdf_embeddable: pb.pdf_embeddable, pdf_warning: pb.pdf_warning }
        : await workspaceBranding(p._scope.workspaceId);
      // Job location branding (migration 798) is more specific than project/workspace branding: a proposal
      // whose job sits at a branded location shows that location's logo and colours, frozen at send.
      if (locationBrand?.branding?.location_id) branding = locationBrand.branding;
    }
    return reply.view('public/proposal.ejs', { customerDoc: true, title: p ? `Proposal ${p.number}` : 'Proposal unavailable', p, error: null, branding, ...extra }, { layout: 'layout-public.ejs' }); };
  const rerender = async (req, reply, error) => { const p = await proposals.publicProposal(req.params.token); return view(reply, p, { error }); };

  app.get('/p/:token', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    // r13 Roofr #33: a signed-in member of the proposal's own workspace is previewing it, not the customer: no view
    // counted and no sent -> viewed. Link-preview fetchers are not counted either. Nothing is sent anywhere.
    const ws = await proposals.proposalWorkspaceByToken(req.params.token);
    const staff = req.auth?.workspace?.id ?? null;
    if (!(ws != null && staff != null && Number(staff) === ws)) await proposals.markViewed(req.params.token);
    if (ws != null && proposals.countsAsView({ method: req.method, userAgent: req.headers['user-agent'], staffWorkspaceId: staff, workspaceId: ws })) await proposals.recordView(req.params.token);
    const p = await proposals.publicProposal(req.params.token);
    if (!p) { reply.code(404); return wantsJson(req) ? { error: 'Proposal unavailable' } : view(reply, null); }
    if (wantsJson(req)) return pub(p);
    // L3 (RX-w8-31): "Sign now" opens this page on the estimator's own device: a banner says so, with the way back to the builder.
    if (req.query.sign_now === '1' && p.can_sign && ws != null && staff != null && Number(staff) === ws) { p.sign_now = true; p.back_url = `/field/proposal?project=${p._scope.projectId}&id=${p.id}`; }
    return view(reply, p);
  });
  // The customer opens a change order from their proposal page: a link for the visit is made server-side (hashed at rest).
  app.get('/p/:token/change-order/:n', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const to = await proposals.openChangeOrderFromProposal(req.params.token, req.params.n);
    if (!to) return reply.code(404).send({ error: 'Change order unavailable' });
    return reply.redirect(to, 303);
  });
  app.post('/p/:token/sign', act(
    async (req) => { const b = req.body || {}; const in_person = await staffOnDevice(req); return proposals.signProposal(req.params.token, { option: b.option, options: b.options, upgrades: b.upgrades, product_choices: b.product_choices, note: b.note, name: b.name, email: b.email, agree: b.agree, signature_png: b.signature_png, signature_strokes: b.signature_strokes, hash: b.hash, in_person, ...signer(req) }); },
    (req) => `/p/${req.params.token}`, rerender));
  app.post('/p/:token/decline', act(
    (req) => proposals.declineProposal(req.params.token, { reason: req.body?.reason }),
    (req) => `/p/${req.params.token}`, rerender));
  app.get('/p/:token/proposal.pdf', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const p = await proposals.publicProposal(req.params.token);
    if (!p) return reply.code(404).send({ error: 'Proposal unavailable' });
    const signed = p.status === 'signed' && p.signed_pdf_path;
    const bytes = await proposals.readStored(signed ? p.signed_pdf_path : p.pdf_path);
    if (!bytes) return reply.code(404).send({ error: 'PDF not available yet' });
    return pdfReply(reply, bytes, `Proposal-${p.number}${signed ? '-signed' : ''}.pdf`);
  });
  app.get('/p/:token/attachments/:file', async (req, reply) => { // r12 BQ-28: /p/<token>/attachments/<n>.pdf
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const m = /^(\d{1,2})\.pdf$/.exec(String(req.params.file || ''));
    const a = m ? await proposals.publicAttachment(req.params.token, m[1]) : null;
    if (!a) return reply.code(404).send({ error: 'Attachment not found' });
    return pdfReply(reply, a.bytes, a.filename);
  });
  // L3 (RX-w8-08): an album image of the customer's own proposal (/p/<token>/photo/<n>): the n-th photo of its Photos layout. The proposal is
  // found by its link and the photo by its place in that proposal's own list, so no photo id from the request is ever read. EXIF/GPS is
  // stripped (photosFor); the thumb is the marked-up one when the proposal shows photo markup.
  app.get('/p/:token/photo/:n', async (req, reply) => {
    if (await limited(req, reply, 'prop-photo', 600)) return reply;
    const img = /^\d{1,2}$/.test(String(req.params.n || '')) ? await proposals.publicAlbumImage(req.params.token, req.params.n) : null;
    if (!img) return reply.code(404).send({ error: 'Photo not found' });
    return reply.header('Content-Type', img.mime).header('Cache-Control', 'private, max-age=300').send(img.buffer);
  });
  app.get('/p/:token/report.pdf', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const p = await proposals.publicProposal(req.params.token);
    const bytes = p ? await proposals.reportBytes(p._scope, p) : null;
    if (!bytes) return reply.code(404).send({ error: 'No measurement report on this proposal' });
    return pdfReply(reply, bytes, `Measure-${p.measure_id}.pdf`);
  });

  // Staff downloads: these paths are not public, so the security hook already required a session (req.auth). Prices are
  // money: a role without money.view (migration 096) gets 403, like Job Profit.
  const staffScope = async (req, reply) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) { reply.code(404).send({ error: 'Project not found' }); return null; }
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await can(scope, 'money.view'))) { reply.code(403).send({ error: 'Proposals are hidden for your role: it needs the "money.view" permission.' }); return null; }
    return scope;
  };
  app.post('/field/proposals/followup-policy', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!req.apps.has('field') || !(await can(scope, 'money.edit'))) return reply.code(403).send({ error: 'Changing quote follow-ups needs Field access and permission to edit money.' });
    const body = req.body || {};
    // HTML forms omit unchecked boxes. JSON clients can use the policy defaults.
    const inputs = String(req.headers['content-type']).includes('application/json')
      ? body : { stop_on_reply: false, stop_on_closed: false, stop_on_change_request: false, ...body };
    const policy = await saveQuoteFollowupPolicy(scope, inputs);
    if (isJson(req)) return { policy };
    return reply.redirect(`/field/proposals?project=${scope.projectId}&saved=policy`, 303);
  });
  const staffPdf = (pick) => async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try {
      const p = await proposals.readProposal(scope, req.params.id);
      const { rel, name } = pick(p);
      const bytes = await proposals.readStored(rel);
      if (!bytes) return reply.code(404).send({ error: 'PDF not available' });
      return pdfReply(reply, bytes, name);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  };
  // L3 (RX-w8-08): the same album image for the staff preview (a draft has no customer link).
  app.get('/field/proposal/:id/photo/:n', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try {
      const p = await proposals.readProposal(scope, req.params.id);
      const img = /^\d{1,2}$/.test(String(req.params.n || '')) ? await proposals.albumImage(scope, p, req.params.n) : null;
      if (!img) return reply.code(404).send({ error: 'Photo not found' });
      return reply.header('Content-Type', img.mime).header('Cache-Control', 'private, no-store').send(img.buffer);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  // L3 (RX-w8-30): the customer's page before anything is sent: read only, nothing counted, nothing frozen.
  app.get('/field/proposal/:id/preview', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    const back = `/field/proposal?project=${scope.projectId}&id=${Number(req.params.id) || 0}`;
    try {
      const p = await proposals.previewProposal(scope, req.params.id);
      p.back_url = back;
      if (['draft', 'sent', 'viewed', 'partially_signed'].includes(p.status) && await can(scope, 'money.edit')) p.sign_now_url = `/field/proposal/${p.id}/sign-now?project=${scope.projectId}`;
      return view(reply, p);
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).type('text/html').send(`<!doctype html><meta charset="utf-8"><title>Preview</title><p>${esc(e.message)}</p><p><a href="${esc(back)}">Back to edit</a></p>`);
    }
  });
  app.post('/field/proposals/change-requests/:id/resolve', async (req, reply) => {
    const scope = await staffScope(req, reply);
    if (!scope) return reply;
    if (!(await can(scope, 'money.edit'))) return reply.code(403).send({ error: 'Editing quotes requires money.edit.' });
    try {
      const result = await resolveQuoteChangeRequest(scope, req.params.id, {
        status: req.body?.status, resolutionNote: req.body?.resolution_note,
      });
      if (isJson(req)) return result;
      return reply.code(303).redirect(`/field/proposal?project=${scope.projectId}&id=${result.proposal_id}`);
    } catch (err) {
      if (!err.crm) throw err;
      return reply.code(err.statusCode).send({ error: err.message });
    }
  });

  // L3 (RX-w8-31): "Sign now". Makes a draft ready (the same step as Send), then opens the customer page on this device.
  app.post('/field/proposal/:id/sign-now', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!(await can(scope, 'money.edit'))) return reply.code(403).send({ error: 'Signing needs the "money.edit" permission.' });
    try {
      const r = await proposals.signNow(scope, { id: req.params.id, revision: req.body?.revision });
      if (isJson(req)) return { id: r.id, public_path: `${r.public_path}?sign_now=1` };
      return reply.redirect(`${r.public_path}?sign_now=1`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      if (isJson(req)) return reply.code(e.statusCode).send({ error: e.message });
      return reply.code(e.statusCode).type('text/html').send(`<!doctype html><meta charset="utf-8"><title>Sign now</title><p>${esc(e.message)}</p><p><a href="/field/proposal?project=${scope.projectId}&amp;id=${Number(req.params.id) || 0}">Back to edit</a></p>`);
    }
  });
  // L3 (RX-w8-38, RX-w3-35): "Changes auto-saved". The builder posts its Edit form here after a pause in typing; it is the
  // same update as "Save and reprice" (same checks, same revision rule), answered as JSON so the page stays where it is.
  app.post('/field/proposal/:id/autosave', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!(await can(scope, 'money.edit'))) return reply.code(403).send({ error: 'Changing proposals needs the "money.edit" permission.' });
    try {
      const body = { ...(req.body || {}) }; // RX-w8-01: a new co-signer contact is made only by Save, never half-typed on an auto-save
      delete body.cosigner_new_name; delete body.cosigner_new_email; delete body.cosigner_new_phone;
      const r = await proposals.updateProposal(scope, { ...body, id: req.params.id });
      return { ok: true, revision: r.revision, saved_at: new Date().toISOString() };
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ ok: false, error: e.message });
    }
  });
  // L3 (RX-w3-35): "Changes auto-saved" in the template editor. One request saves ONE section of the page (title, details,
  // one option, or the items) through the same store call as that section's Save button (same checks, same revision rule),
  // answered as JSON. A blank revision is refused here, so an autosave can never skip the stale check. Creating things
  // (a new template, a duplicate, an archive) is never reachable from here.
  const TEMPLATE_SECTIONS = {
    title: (scope, id, b) => templateStore.renameProposalTemplate(scope, { template_id: id, name: b.name, revision: b.revision }),
    details: (scope, id, b) => { const x = { ...b, template_id: id }; delete x.name; delete x.sections; return templateStore.upsertProposalTemplate(scope, x); }, // the title is saved on its own
    option: (scope, id, b) => templateStore.setTemplateOption(scope, { ...b, template_id: id }),
    items: (scope, id, b) => templateStore.setTemplateItems(scope, { ...b, template_id: id }),
  };
  app.post('/field/templates/:id/autosave', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    if (!(await can(scope, 'money.edit'))) return reply.code(403).send({ ok: false, error: 'Changing the catalog or templates needs the "money.edit" permission. Ask the workspace owner to change your role on Team.' });
    const body = { ...(req.body || {}) };
    const run = Object.hasOwn(TEMPLATE_SECTIONS, body.section) ? TEMPLATE_SECTIONS[body.section] : null;
    if (!run) return reply.code(400).send({ ok: false, error: 'Unknown section.' });
    if (body.revision == null || String(body.revision).trim() === '') return reply.code(400).send({ ok: false, error: 'The page has no revision to save against. Reload it.' });
    try {
      const r = await run(scope, req.params.id, body);
      return { ok: true, section: body.section, revision: r.revision, saved_at: new Date().toISOString() };
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ ok: false, error: e.message });
    }
  });
  // L5 (RX-w1-31): "Changes auto-saved" on the job page Overview form. The edited fields go through the same store call as the
  // Save job button (updateJob: validation, jobs.edit, price-edit gate, assigned-only rule, revision check; a stale revision is
  // 409 and writes nothing), answered as JSON. Status, workflow, Sales Rep and Crew are refused here (explicit actions only).
  app.post('/field/job/:id/autosave', async (req, reply) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ ok: false, error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    try {
      const r = await autosaveJob(scope, req.params.id, { ...(req.body || {}) });
      return { ok: true, revision: r.revision, saved: r.saved, saved_at: new Date().toISOString() };
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ ok: false, error: e.message });
    }
  });
  app.get('/field/proposal/:id/proposal.pdf', staffPdf((p) => ({ rel: p.pdf_path, name: `Proposal-${p.number || p.id}.pdf` })));
  // Roofr lane H (RX-w3-08 / RX-w8-29): a numbered PDF snapshot of a proposal.
  app.get('/field/proposal/:id/version/:n/proposal.pdf', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try {
      const out = await lists.versionBytes(scope, req.params.id, req.params.n);
      if (!out) return reply.code(404).send({ error: 'Snapshot not found' });
      return pdfReply(reply, out.bytes, out.name);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  app.get('/field/proposal/:id/signed.pdf', staffPdf((p) => ({ rel: p.signed_pdf_path, name: `Proposal-${p.number || p.id}-signed.pdf` })));
  app.get('/field/order/:id/order.pdf', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try { const out = await orders.orderPdf(scope, req.params.id); return pdfReply(reply, Buffer.from(out.bytes), out.filename); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  app.get('/field/job-order/:id/order.pdf', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try { const out = await orders.orderPdfById(scope, req.params.id); return pdfReply(reply, Buffer.from(out.bytes), out.filename); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  app.get('/field/job-order/:id/order.csv', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try { const out = await orders.orderCsvById(scope, req.params.id); return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${out.filename}"`).send(out.csv); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  app.get('/field/order/:id/order.csv', async (req, reply) => {
    const scope = await staffScope(req, reply); if (!scope) return reply;
    try { const out = await orders.orderCsv(scope, req.params.id); return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${out.filename}"`).send(out.csv); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
  // ---- change orders (/c/<token>) ----
  const coPub = (c) => ({ id: c.id, number: c.number, proposal_number: c.proposal_number, proposal_path: c.proposal_path, status: c.status, can_sign: c.can_sign, hash: c.pdf_sha256, description: c.description, option_label: c.option_label,
    lines: c.lines.map(l => ({ ...(l.id ? { id: l.id } : {}), description: l.description, qty: l.qty, unit: l.unit, unit_price_cents: l.unit_price_cents, line_total_cents: l.line_total_cents, ...(l.taxable ? { taxable: true } : {}) })),
    // RX-w3-19: sections with their subtotals and the tax, only when the change order has them (an older one answers as before).
    ...(c.grouped ? { sections: c.groups.map(g => ({ name: g.name, subtotal_cents: g.subtotal_cents, lines: g.lines.map(l => l.id) })), subtotal_cents: c.subtotal_cents, tax_rate_bp: c.tax_rate_bp, tax_cents: c.tax_cents } : {}),
    delta_cents: c.delta_cents, original_total_cents: c.original_total_cents, new_total_cents: c.new_total_cents, sent_at: c.sent_at, signed_at: c.signed_at });
  const coView = (reply, c, extra = {}) => reply.view('public/change-order.ejs', { customerDoc: true, title: c ? `Change order #${c.number}` : 'Change order unavailable', c, error: null, ...extra }, { layout: 'layout-public.ejs' });
  const coRerender = async (req, reply, error) => coView(reply, await proposals.publicChangeOrder(req.params.token), { error });
  app.get('/c/:token', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const c = await proposals.publicChangeOrder(req.params.token);
    if (!c) { reply.code(404); return wantsJson(req) ? { error: 'Change order unavailable' } : coView(reply, null); }
    return wantsJson(req) ? coPub(c) : coView(reply, c);
  });
  app.post('/c/:token/sign', act(
    (req) => { const b = req.body || {}; return proposals.signChangeOrder(req.params.token, { name: b.name, email: b.email, agree: b.agree, signature_png: b.signature_png, signature_strokes: b.signature_strokes, hash: b.hash, ...signer(req) }); },
    (req) => `/c/${req.params.token}`, coRerender));
  app.get('/c/:token/change-order.pdf', async (req, reply) => {
    if (await limited(req, reply, 'prop-view', 120)) return reply;
    const c = await proposals.publicChangeOrder(req.params.token);
    const bytes = c ? await proposals.readStored(c.pdf_path) : null;
    if (!bytes) return reply.code(404).send({ error: 'Change order unavailable' });
    return pdfReply(reply, bytes, `ChangeOrder-${c.proposal_number}-${c.number}${c.status === 'signed' ? '-signed' : ''}.pdf`);
  });
}
