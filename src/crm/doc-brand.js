// src/crm/doc-brand.js — the company header on estimates and invoices (branded documents, 2026-10-05).
// One resolver feeds the public /d/<token> page and the server-built PDF (src/crm/invoice-pdf.js), so both show the
// same company the document belongs to: its PROJECT's payment settings (name, address, phone, email; frozen into the
// snapshot when the document was sent), the project's domain as the website, the project's logo or matching workspace branding (logo + colour,
// src/field/settings.js), and per-project public-facing fields kept in field_workspace_kv the way branding is kept:
//   docs.p<projectId>.contact_email public project response address, independent of business/billing email
//   docs.p<projectId>.contact_name  the person named on the contact line ("Workspace Owner")
//   docs.p<projectId>.payable_to    payment terms / who checks are made out to
// No migration. Everything falls back: no business name -> the project's name; no payable_to -> "All checks should be
// made out to <name>." The job location comes only from the job this document is linked to, in the same workspace and
// project, and only when that job belongs to the same customer, so one customer's address never lands on another's paper.
import { one } from '../db.js';
import { str, fail } from './store.js';
import { documentBranding, getSetting, setSetting } from '../field/settings.js';
import { docLogo, documentIdentity, MAX_DOC_LOGO_BYTES, NAVY, pick } from './doc-brand-core.js';
import { brandKitFor } from '../brand-kit.js'; // Brand Kit resolver (migration 903): approved kit first, fallback chain otherwise
export { NAVY } from './doc-brand-core.js';

export const DOC_KEYS = { contact_name: 'contact_name', contact_phone: 'contact_phone', contact_email: 'contact_email', logo: 'logo', payable_to: 'payable_to', tax_id: 'tax_id' /* W6.1 D-A6-028: the business tax ID */ };
const key = (projectId, k) => `docs.p${Number(projectId)}.${k}`;

// The public-facing document fields, for the Payments > Settings form.
export async function docSettings(workspaceId, projectId) {
  const out = {};
  for (const k of Object.keys(DOC_KEYS)) out[k] = (await getSetting(workspaceId, key(projectId, k), '')) || '';
  return out;
}
// Saves only the fields present in the input, so an API caller that posts the older form does not wipe them.
export async function saveDocSettings(workspaceId, projectId, input = {}) {
  if (input.doc_contact_name !== undefined) await setSetting(workspaceId, key(projectId, 'contact_name'), str(input.doc_contact_name, { max: 80, label: 'Contact name' }));
  if (input.doc_contact_phone !== undefined) {
    const phone = str(input.doc_contact_phone, { max: 40, label: 'Contact phone' });
    if (phone && !/^[0-9+()\-.\sx]{7,40}$/i.test(phone)) fail(400, 'Use a valid contact phone');
    await setSetting(workspaceId, key(projectId, 'contact_phone'), phone);
  }
  if (input.doc_contact_email !== undefined) {
    const email = str(input.doc_contact_email, { max: 160, label: 'Public document contact email' });
    if (email && !/^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(email)) fail(400, 'Use a valid public document contact email');
    await setSetting(workspaceId, key(projectId, 'contact_email'), email);
  }
  if (String(input.remove_doc_logo) === '1') await setSetting(workspaceId, key(projectId, 'logo'), '');
  else if (input.doc_logo_data) {
    const logo = docLogo(input.doc_logo_data);
    if (!logo) fail(400, `Document logo must be a PNG or JPEG file up to ${MAX_DOC_LOGO_BYTES / 1024} KB`);
    await setSetting(workspaceId, key(projectId, 'logo'), logo);
  }
  if (input.doc_payable_to !== undefined) await setSetting(workspaceId, key(projectId, 'payable_to'), str(input.doc_payable_to, { max: 300, label: 'Payment terms' }));
  if (input.doc_tax_id !== undefined) await setSetting(workspaceId, key(projectId, 'tax_id'), taxIdOf(input.doc_tax_id, 'Business tax ID')); // W6.1 D-A6-028
}

// W6.1 D-A6-028: a tax ID (EIN, VAT or any number) is letters, digits, spaces, dots, dashes and slashes, up to 40 characters; blank clears it.
export function taxIdOf(v, label = 'Tax ID') {
  const s = str(v, { max: 40, label }).replace(/\s+/g, ' ');
  if (s && !/^[A-Za-z0-9][A-Za-z0-9 ./-]*$/.test(s)) fail(400, `${label} uses letters, digits, spaces, dots, dashes and slashes`);
  return s;
}

// W6.1 D-A6-026: the words, the logo place and the colour on the invoice page and PDF. Stored per project as one JSON value in
// field_workspace_kv (like the fields above, no migration). Pure normalizer first; the printed paper falls back to the defaults.
export const LAYOUT_LABELS = { invoice: 'Invoice', estimate: 'Estimate', credit: 'Credit memo', billed_to: 'Billed to', due_date: 'Due Date', balance_due: 'Balance due', tax_id: 'Tax ID' };
export const LOGO_POSITIONS = ['left', 'right', 'none'];
export function normalizeLayout(input = {}) {
  const labels = {};
  for (const k of Object.keys(LAYOUT_LABELS)) {
    const raw = input.labels && typeof input.labels === 'object' ? input.labels[k] : input[`label_${k}`];
    if (raw == null || String(raw).trim() === '') continue;
    const v = str(raw, { max: 24, label: `Label ${k.replace('_', ' ')}` }).replace(/\s+/g, ' ');
    if (!/^[A-Za-z0-9][A-Za-z0-9 .,&'/-]*$/.test(v)) fail(400, `Label ${k.replace('_', ' ')} uses letters, digits, spaces and . , & ' / -`);
    if (v !== LAYOUT_LABELS[k]) labels[k] = v;
  }
  const pos = String(input.logo_position || 'left');
  if (!LOGO_POSITIONS.includes(pos)) fail(400, 'Logo position is left, right or none');
  const color = String(input.color || '').trim().toLowerCase();
  if (color && !/^#[0-9a-f]{6}$/.test(color)) fail(400, 'Colour is a hex value like #1f3a5f');
  return { labels, logo_position: pos, color };
}
export async function readLayout(workspaceId, projectId) {
  let raw = null;
  try { raw = JSON.parse((await getSetting(workspaceId, key(projectId, 'layout'), '')) || 'null'); } catch { raw = null; }
  try { return normalizeLayout(raw || {}); } catch { return normalizeLayout({}); }
}
export async function saveLayout(workspaceId, projectId, input = {}) {
  const l = normalizeLayout(input);
  await setSetting(workspaceId, key(projectId, 'layout'), JSON.stringify(l));
  return l;
}

const site = (domain) => String(domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');

// doc = payments.documentView shape (workspace_id, project_id, contact_id, field_job_id, snapshot).
export async function documentBrand(doc) {
  const ws = doc.workspace_id; const pid = doc.project_id;
  const [cfg, project, brand, extra, layout, profile, projectCount] = await Promise.all([
    one('SELECT business_name, business_address, business_phone, business_email FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [pid, ws]).catch(() => null),
    one('SELECT name, domain FROM projects WHERE id=? AND workspace_id=?', [pid, ws]).catch(() => null),
    documentBranding(doc),
    docSettings(ws, pid),
    readLayout(ws, pid),
    one('SELECT trade_name, legal_name, phone, email, address_line, city, state, postal_code, rep_name, rep_phone, branded_domain FROM workspace_profile WHERE workspace_id=?', [ws]).catch(() => null),
    one('SELECT COUNT(*) AS n FROM projects WHERE workspace_id=?', [ws]).catch(() => null),
  ]);
  const b = doc.snapshot?.business || {};
  let job = null; let salesRep = '';
  if (doc.field_job_id) {
    const j = await one('SELECT job_code, address, contact_id, sales_rep FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [doc.field_job_id, ws, pid]).catch(() => null);
    if (j && (j.contact_id == null || Number(j.contact_id) === Number(doc.contact_id))) {
      job = { code: j.job_code || '', address: j.address || '' };
      salesRep = j.sales_rep || '';
    }
  }
  const identity = documentIdentity({
    snapshot: b, settings: cfg || {}, project, profile, workspaceBrand: brand, singleProject: Number(projectCount?.n) === 1,
    extra, layout, salesRep,
  });
  const out = {
    ...identity, color: brand.location_color || identity.color, branding: brand, labels: { ...LAYOUT_LABELS, ...layout.labels }, logo_position: layout.logo_position, tax_id: pick(b.tax_id, extra.tax_id),
    website: site(project?.domain), payable_to: extra.payable_to || `All checks should be made out to ${identity.name}.`, job,
  };
  // Brand Kit (D4): an APPROVED kit wins for documents. No approved kit ->
  // brandKitFor returns the fallback chain and this block changes nothing.
  try {
    const kit = await brandKitFor(ws, pid);
    if (kit && kit.source === 'kit') {
      out.brand_kit = kit;
      if (kit.primary) out.color = kit.primary;
      const kitLogo = docLogo(kit.logo_light_bg);
      if (kitLogo && layout.logo_position !== 'none') out.logo = kitLogo;
    }
  } catch { /* a kit read failure never breaks a document */ }
  return out;
}

// Claim estimates carry the real job ID but no CRM document customer snapshot.
export async function fieldEstimateBrand(scope, jobId) {
  const job = await one('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
  return documentBrand({ workspace_id: scope.workspaceId, project_id: scope.projectId, field_job_id: job?.id, contact_id: job?.contact_id });
}

// The contact line under the company name and in the footer: person, phone, email and website, each only when set.
// Email stays even when the project has a domain; a website used to replace it, so the PDF header dropped the address
// the customer writes to.
export const contactLine = (brand) => [brand.contact_name, brand.phone, brand.email, brand.website].filter(Boolean).join('  ·  ');
// Used by the tests and the sample generator: the brand a document gets with nothing configured.
export const fallbackBrand = (doc = {}) => {
  const b = doc.snapshot?.business || {};
  const name = pick(b.name, 'Our company');
  return { labels: { ...LAYOUT_LABELS }, logo_position: 'left', tax_id: b.tax_id || '', name, contact_name: '', address: b.address || '', phone: b.phone || '', email: b.email || '', contact_email: '', website: '', logo: '', color: NAVY, payable_to: `All checks should be made out to ${name}.`, job: null };
};

