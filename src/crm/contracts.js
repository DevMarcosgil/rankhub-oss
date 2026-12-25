// r13-crm GHL #31: generic contract templates (CPS service agreements and the like) with merge fields, signed on the
// device in person (drawn signature + typed name + "I agree", the same signature_pad form as Field documents), and a
// completion audit certificate: signer, sha256 of the signer's IP (never the IP itself), browser, timestamps and the
// sha256 of the exact contract PDF the signer saw.
//
// The contract text is frozen when the contract is made (merge fields filled then), and its PDF is drawn
// deterministically from that text and the creation time, so the PDF can be rebuilt at any time and its sha256 still
// matches doc_sha256. The certificate PDF is deterministic too (its own dates are the signing time). Nothing is
// emailed here. W6.3 (src/crm/contract-w63.js) adds the signer's own page: a contract can be sent by email, by text or as a link, and signed
// from the link (drawn or typed, whichever the template allows).
// Who: templates are owner/admin; making and signing a contract needs documents.edit; reading needs documents.view.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { emitEvent } from './events.js'; // wave 2 lane 17: Documents & Contracts trigger
import { mergerFor } from './email-templates.js';
import { newDoc, Flow } from '../field/pdf.js';
import { parseSignaturePng } from '../field/signatures.js';
import * as team from '../field/team.js';
import { embedPngSafe, SMALL_PNG_PIXELS } from '../util/png-guard.js';
import { normalizeModes, modesOf, methodFor, expandBlocks, checkTemplateBlocks, fillDeal, dealVarsFor, copyTemplateFiles, alertSigned, DECLINE_LABELS } from './contract-w63.js'; // W6.3 (DECLINE_LABELS: W6.4)

export const STATUSES = ['draft', 'signed', 'void'];
export const SAMPLE = `SERVICE AGREEMENT

This agreement is between {{custom.company_name}} ("Contractor") and {{contact.name}} ("Customer").

1. Services. Contractor will provide the services described in the attached proposal or work order.
2. Schedule. Work starts on a date both parties agree in writing.
3. Payment. Customer pays the amounts on the invoice by its due date.
4. Changes. Any change to the scope is agreed in writing before the work is done.

Signed electronically on this device.`;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const ipHash = (ip) => crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`contract-ip:${String(ip || '')}`).digest('hex');
const iso = (v) => (v == null ? null : new Date(v).toISOString());
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const truthy = (v) => v === true || v === 'on' || v === '1' || v === 'true' || v === 'yes';

// ---------- templates (owner/admin) ----------
export async function listTemplates(scope, { includeArchived = false } = {}) {
  return q(`SELECT id, name, category, body, sign_modes, expiry_days, archived_at, created_at, updated_at FROM crm_contract_templates WHERE workspace_id=? AND project_id=?${includeArchived ? '' : ' AND archived_at IS NULL'} ORDER BY name, id LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
export async function saveTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const category = str(input.category, { max: 40, label: 'Category' });
  const body = str(input.body, { max: 50000, min: 1, label: 'Contract text' });
  // W6.3: the signature types this template allows (blank = the project's default) and how long its signing link works (blank = the project's default).
  const modes = input.sign_modes === undefined || String(input.sign_modes).trim() === '' ? null : normalizeModes(input.sign_modes);
  const days = input.expiry_days === undefined || String(input.expiry_days).trim() === '' ? null : Number(input.expiry_days);
  if (days != null && (!Number.isInteger(days) || days < 1 || days > 90)) fail(400, 'Links work for 1 to 90 days');
  await checkTemplateBlocks(scope, body); // a {{block:Name}} that is not in the library is refused now, not when a contract is made
  if (input.template_id) {
    const t = await one('SELECT id FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    await q('UPDATE crm_contract_templates SET name=?, category=?, body=?, sign_modes=?, expiry_days=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, category, body, modes, days, t.id, scope.workspaceId, scope.projectId]);
    return { id: Number(t.id) };
  }
  const r = await q('INSERT INTO crm_contract_templates (workspace_id, project_id, name, category, body, sign_modes, expiry_days, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, category, body, modes, days, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'contract_template.created',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, r.insertId, name]);
  return { id: Number(r.insertId) };
}
export async function archiveTemplate(scope, input) {
  const t = await one('SELECT id, archived_at FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  const archive = input.archived === undefined ? true : truthy(input.archived);
  await q('UPDATE crm_contract_templates SET archived_at=? WHERE id=?', [archive ? new Date() : null, t.id]);
  return { id: Number(t.id), archived: archive };
}

// ---------- PDFs (pure, deterministic) ----------
// view: { id, title, body, created_at }. Same view -> same bytes.
export async function contractPdf(view, { business = '' } = {}) {
  const ctx = await newDoc({ title: view.title, at: new Date(view.created_at) });
  const f = new Flow(ctx, `${business || 'Contract'} · Contract ${view.id}`);
  f.h1(view.title);
  f.muted(`Contract ${view.id} · prepared ${new Date(view.created_at).toISOString().slice(0, 10)}`);
  f.rule();
  f.text(view.body, { size: 10.5, gap: 4 });
  f.finish();
  return Buffer.from(await ctx.doc.save({ useObjectStreams: false }));
}
// cert: { contract_id, title, doc_sha256, signer_name, signer_email, signer_ip_hash, signer_user_agent, created_at,
// signed_at, signature_png (Buffer|null), sign_method, business }.
// W6.3: how the signer signed, in words. An older contract (no recorded method) was always drawn on the business device.
export function signingText(method) {
  switch (method) {
    case 'type': return 'Typed name and "I agree", on the business device';
    case 'draw_link': return 'Drawn signature, typed name and "I agree", from the signer\'s own signing link';
    case 'type_link': return 'Typed name and "I agree", from the signer\'s own signing link';
    default: return 'Drawn signature, typed name and "I agree", on the business device';
  }
}
export async function certificatePdf(cert) {
  const ctx = await newDoc({ title: `Certificate of completion · Contract ${cert.contract_id}`, at: new Date(cert.signed_at) });
  const f = new Flow(ctx, `${cert.business || 'Contract'} · Certificate of completion · Contract ${cert.contract_id}`);
  f.h1('Certificate of completion');
  f.muted('Audit record of the electronic signature on this contract.');
  f.rule();
  f.table([{ label: 'Item', w: 0.32 }, { label: 'Value', w: 0.68 }], [
    ['Contract', `${cert.contract_id} · ${cert.title}`],
    ['Signer', cert.signer_name || ''],
    ['Signer email', cert.signer_email || 'not given'],
    ['Signed (UTC)', iso(cert.signed_at)],
    ['Prepared (UTC)', iso(cert.created_at)],
    ['Signing method', signingText(cert.sign_method)],
    ['Browser', String(cert.signer_user_agent || 'not recorded').slice(0, 90)],
  ]);
  f.space(10);
  f.h2('Document fingerprint');
  f.text('SHA-256 of the contract PDF the signer saw:', { size: 9 });
  f.text(cert.doc_sha256, { size: 9 });
  f.h2('Signer IP');
  f.text('Keyed SHA-256 of the IP address (the address itself is not stored):', { size: 9 });
  f.text(cert.signer_ip_hash || 'not recorded', { size: 9 });
  for (const [i, s] of (cert.signers || []).entries()) { // lane A D-A1-144: one block per signer, in signing order (absent for one signer)
    f.h2(`Signer ${i + 1}${s.role ? `: ${s.role}` : ''}`);
    f.table([{ label: 'Item', w: 0.32 }, { label: 'Value', w: 0.68 }], [
      ['Name', s.typed_name || s.name], ['Email', s.email || 'not given'], ['Signed (UTC)', s.signed_at || ''], ['Signing method', signingText(s.sign_method)],
      ['Browser', String(s.user_agent || 'not recorded').slice(0, 90)], ['IP (keyed SHA-256)', s.ip_hash || 'not recorded'],
    ]);
    if (s.signature_png) {
      try {
        const png = await embedPngSafe(ctx.doc, s.signature_png, { maxPixels: SMALL_PNG_PIXELS });
        const w = 200; const h = Math.min(80, (png.height / png.width) * w);
        f.need(h + 8); f.page.drawImage(png, { x: 54, y: f.y - h, width: w, height: h }); f.y -= h + 8;
      } catch { f.muted('The signature image could not be drawn.'); }
    }
  }
  if (cert.signature_png) {
    try {
      const png = await embedPngSafe(ctx.doc, cert.signature_png, { maxPixels: SMALL_PNG_PIXELS }); // r13 v3: bomb gate
      const w = 220; const h = Math.min(90, (png.height / png.width) * w);
      f.h2('Signature');
      f.need(h + 8);
      f.page.drawImage(png, { x: 54, y: f.y - h, width: w, height: h });
      f.y -= h + 8;
    } catch { f.muted('The signature image could not be drawn.'); }
  }
  f.finish();
  return Buffer.from(await ctx.doc.save({ useObjectStreams: false }));
}

// ---------- contracts ----------
async function business(scope) {
  const p = await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return p?.name || '';
}
export async function listContracts(scope, { contactId = null } = {}) {
  // W6.4 D-A1-136 (flag docDeclinedList): a declined contract says so, with the reason. Flag off = the statement as before.
  const declined = config.crm.docDeclinedList ? ', k.declined_at, k.decline_reason' : '';
  const rows = await q(`SELECT k.id, k.title, k.status, k.contact_id, c.name AS contact_name, k.signer_name, k.signed_at, k.created_at, k.doc_sha256, k.sent_at, k.expires_at${declined}
    FROM crm_contracts k LEFT JOIN crm_contacts c ON c.id=k.contact_id AND c.workspace_id=k.workspace_id
    WHERE k.workspace_id=? AND k.project_id=?${contactId ? ' AND k.contact_id=?' : ''} ORDER BY k.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...(contactId ? [contactId] : [])]);
  return config.crm.docDeclinedList ? rows.map((r) => ({ ...r, decline_label: r.declined_at ? (DECLINE_LABELS[r.decline_reason] || 'Declined') : '' })) : rows;
}
// W6.4 D-A1-149 (flag docTemplateClone; owner/admin, the handler checks): a copy of a template's text and settings, named "... (copy)".
// Its files are not copied: a file is stored once and shared, so copying it would tie two templates to one stored file.
export async function cloneTemplate(scope, input) {
  if (!config.crm.docTemplateClone) fail(404, 'Not found');
  const t = await one('SELECT * FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  const name = `${String(t.name).slice(0, 110)} (copy)`;
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_contract_templates (workspace_id, project_id, name, category, body, sign_modes, expiry_days, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, name, t.category, t.body, t.sign_modes, t.expiry_days, scope.userId ?? null]);
    await activity(db, scope, 'contract_template.cloned', Number(r.insertId), `${name} (from template ${t.id})`);
    return { id: Number(r.insertId), name };
  });
}
export async function readContract(scope, id) {
  const k = await one('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Contract'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Contract not found');
  return k;
}
export async function createContract(scope, input) {
  await team.requirePerm(scope, 'documents.edit', 'Making a contract');
  return makeContract(scope, input);
}
// The contract itself, with no permission check: the workflow step Send Documents and Contracts (wave 2 lane 17) drafts one with no user.
export async function makeContract(scope, input) {
  const t = await one('SELECT * FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  let contactId = null;
  if (input.contact_id) {
    const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    contactId = Number(c.id);
  }
  // W6.3: blocks from the content library, then {{deal.*}} from the contact's deal, then the usual merge fields (contact, custom values, ...).
  const dealRef = await dealVarsFor({ get: one, all: q }, scope, contactId, input.opportunity_id);
  const merge0 = await mergerFor(scope, contactId);
  const merge = async (text) => merge0(fillDeal(text, dealRef.vars));
  const title = str(await merge(input.title || t.name), { max: 200, min: 1, label: 'Title' });
  const body = (await merge(await expandBlocks({ get: one, all: q }, scope, t.body))).slice(0, 50000);
  const { getSettings } = await import('./contract-w63.js');
  const modes = t.sign_modes ? normalizeModes(t.sign_modes) : normalizeModes((await getSettings(scope)).sign_modes);
  const created = new Date(Math.floor(Date.now() / 1000) * 1000); // whole seconds: DATETIME(3) round-trips exactly
  return tx(async (db) => {
    const r = await db.run("INSERT INTO crm_contracts (workspace_id, project_id, template_id, contact_id, title, body, doc_sha256, status, created_by, created_at, sign_modes, opportunity_id) VALUES (?,?,?,?,?,?,'',?,?,?,?,?)",
      [scope.workspaceId, scope.projectId, t.id, contactId, title, body, 'draft', scope.userId ?? null, toMysql(created), modes, dealRef.id]);
    const id = Number(r.insertId);
    const pdf = await contractPdf({ id, title, body, created_at: created }, { business: await business(scope) });
    const hash = sha256(pdf);
    await db.run('UPDATE crm_contracts SET doc_sha256=? WHERE id=?', [hash, id]);
    await activity(db, scope, 'contract.created', id, `${title}${contactId ? ` for contact ${contactId}` : ''}`);
    await (await import('./pay-contract-w61.js')).copyTemplateItems(db, scope, t.id, id); // W6.1 D-A6-011: the template's products
    await copyTemplateFiles(db, scope, t.id, id); // W6.3 D-A1-139: the template's files travel with each contract
    return { id, doc_sha256: hash };
  });
}
export async function contractBytes(scope, k) {
  return contractPdf({ id: Number(k.id), title: k.title, body: k.body, created_at: k.created_at }, { business: await business(scope) });
}
// In-person signing on this device. req facts (ip, user agent) come from the request, never the form.
export async function signContract(scope, input, { ip = '', userAgent = '' } = {}) {
  await team.requirePerm(scope, 'documents.edit', 'Signing a contract on this device');
  return signCore(scope, input, { ip, userAgent, via: 'device' });
}
// The signing itself, shared by the device and the signer's own link (src/crm/contract-w63.js signPublic). No permission check here: the
// device path checks documents.edit above, and the link path is its own proof. Re-checks the state, the link's expiry and the document's
// fingerprint under a row lock. via: 'device' | 'link'.
export async function signCore(scope, input, { ip = '', userAgent = '', via = 'device', linkId = null } = {}) {
  if (!truthy(input.agree)) fail(400, 'Tick "I agree" to sign.');
  const typed = str(input.typed_name, { max: 120, min: 2, label: 'Typed name' });
  const email = str(input.signer_email, { max: 190, label: 'Signer email' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Signer email does not look like an email address');
  const peek = await readContract(scope, input.contract_id);
  if (await (await import('./contract-signers-w64d.js')).hasSigners(null, scope, peek.id)) fail(409, 'This contract has several signers. Each one signs from their own link.'); // lane A D-A1-144 (only a contract with signers)
  const hasPng = typeof input.png === 'string' && input.png.trim() !== '';
  const method = methodFor(peek.sign_modes, hasPng); // draw needs a picture and drawing allowed; type needs typing allowed (W6.3 D-A1-141)
  const png = hasPng ? parseSignaturePng(input.png) : null;
  const bytes = await contractBytes(scope, peek);
  const signed = await tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.id, scope.workspaceId, scope.projectId]);
    if (k.status === 'signed') fail(409, 'This contract is already signed.');
    if (k.status === 'void') fail(410, 'This contract was voided.');
    if (k.declined_at) fail(409, 'This contract was declined, so it cannot be signed.'); // W6.4 D-A1-136
    if (via === 'link') {
      const l = await db.get('SELECT revoked_at, (expires_at <= NOW(3)) AS is_expired FROM crm_contract_links WHERE id=? AND contract_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [linkId, k.id, scope.workspaceId, scope.projectId]);
      if (!l || l.revoked_at) fail(410, 'This signing link was turned off. Ask the sender for a new one.');
      if (Number(l.is_expired)) fail(410, 'This signing link has expired. Ask the sender for a new one.');
    }
    if (sha256(bytes) !== k.doc_sha256) fail(409, 'The contract changed since it was prepared. Make a new one.');
    const signedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    await db.run("UPDATE crm_contracts SET status='signed', signer_name=?, signer_email=?, signer_ip_hash=?, signer_user_agent=?, signature_png=?, sign_method=?, signed_at=? WHERE id=? AND workspace_id=? AND project_id=?",
      [typed, email || null, ipHash(ip), String(userAgent || '').slice(0, 255), png, via === 'link' ? `${method}_link` : method, toMysql(signedAt), k.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'contract.signed', k.id, `${k.title} signed by ${typed}${via === 'link' ? ' (signing link)' : ''}`);
    await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'signed', document_type: 'contract', document_id: Number(k.id), title: k.title });
    return { id: Number(k.id), status: 'signed', signed_at: signedAt.toISOString(), doc_sha256: k.doc_sha256, title: k.title };
  });
  await alertSigned(null, scope, { id: signed.id, title: signed.title }); // W6.3 D-A1-138: the team is told (never fails the signing)
  const billing = await (await import('./pay-contract-w61.js')).onContractSigned(scope, signed.id); // W6.1 D-A6-011: an invoice for the contract's products; never fails the signing
  const { title: _t, ...out } = signed;
  return billing.invoice_id ? { ...out, invoice_id: billing.invoice_id } : out;
}
export async function voidContract(scope, input) {
  const k = await readContract(scope, input.contract_id);
  if (k.status === 'void') return { id: Number(k.id), status: 'void' };
  await q("UPDATE crm_contracts SET status='void', voided_at=CURRENT_TIMESTAMP(3) WHERE id=?", [k.id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'contract.voided',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, k.id, k.title]);
  return { id: Number(k.id), status: 'void' };
}
// The audit certificate facts (no IP, no signature bytes in JSON; the PDF carries the signature image).
export async function certificate(scope, id) {
  const k = await readContract(scope, id);
  if (k.status !== 'signed') fail(409, 'The certificate exists once the contract is signed.');
  const signers = await (await import('./contract-signers-w64d.js')).certificateSigners(scope, k.id); // lane A D-A1-144: [] for one signer
  return { contract_id: Number(k.id), title: k.title, doc_sha256: k.doc_sha256, signer_name: k.signer_name, signer_email: k.signer_email || '', signer_ip_hash: k.signer_ip_hash, signer_user_agent: k.signer_user_agent || '', created_at: iso(k.created_at), signed_at: iso(k.signed_at), business: await business(scope), has_signature: !!k.signature_png, sign_method: k.sign_method || '', ...(signers.length ? { signers } : {}) };
}
export async function certificateBytes(scope, id) {
  const cert = await certificate(scope, id);
  const k = await readContract(scope, id);
  if (cert.signers) return certificatePdf({ ...cert, signature_png: null, signers: await (await import('./contract-signers-w64d.js')).certificateSigners(scope, k.id, { withPng: true }) }); // lane A D-A1-144: each signer's own row and signature
  return certificatePdf({ ...cert, signature_png: k.signature_png ? Buffer.from(k.signature_png) : null });
}
