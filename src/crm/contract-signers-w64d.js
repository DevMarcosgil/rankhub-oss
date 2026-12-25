// GHL parity lane A (2026-11-13): contracts, each part behind its own flag in config.crm (default off).
//   D-A1-144 several signers (docMultiSigner): a DRAFT contract gets up to 5 signers, each with a role (Homeowner, Co-owner, Contractor...),
//            a place in the signing order and their own signing link. Staff make the links and send them themselves: nothing is emailed
//            or texted here. A signer can sign only when everyone before them has signed; the contract is signed when the last one signs.
//            The certificate lists every signer. Rows already made keep working if the flag is turned off later (the data decides).
//   D-A1-146 activity timeline (docTimeline): prepared, sent, opened (per link), signed (per signer), declined, voided, in time order.
//   D-A1-149 share a template with another project of the same workspace (docTemplateShare): a copy of its text and settings.
//   GHL-195  pay inside the contract (contractPayNow): when signing makes the contract's invoice (W6.1 D-A6-011), the signer is taken
//            straight to that invoice's own page to pay it, through the invoice payment path that already exists.
// Every query names the workspace and the project. The signer's IP is kept only as a keyed hash, as for one signer.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { emitEvent } from './events.js';
import * as team from '../field/team.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { parseSignaturePng } from '../field/signatures.js';

export const SIGNER_MAX = 5;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const off = () => fail(404, 'Not found');
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const truthy = (v) => v === true || v === 'on' || v === '1' || v === 'true' || v === 'yes';

// ---------- pure ----------
// Signers from a form (signer_name_<i>, signer_role_<i>, signer_email_<i>, i = 0..4, in signing order) or a JSON list. Blank rows are skipped.
export function signersOf(input = {}) {
  let raw = input.signers;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw || '[]'); } catch { fail(400, 'Signers must be valid JSON'); } }
  if (!Array.isArray(raw)) {
    raw = [];
    for (let i = 0; i < SIGNER_MAX + 5; i++) {
      const name = String(input[`signer_name_${i}`] ?? '').trim();
      if (name || String(input[`signer_role_${i}`] ?? '').trim() || String(input[`signer_email_${i}`] ?? '').trim()) raw.push({ name, role: input[`signer_role_${i}`], email: input[`signer_email_${i}`] });
    }
  }
  if (raw.length > SIGNER_MAX) fail(400, `Use up to ${SIGNER_MAX} signers on one contract`);
  return raw.map((r, i) => {
    const name = str(r?.name, { max: 120, min: 2, label: `Signer ${i + 1} name` });
    const role = str(r?.role, { max: 60, label: `Signer ${i + 1} role` });
    const email = str(r?.email, { max: 190, label: `Signer ${i + 1} email` }).toLowerCase();
    if (email && !EMAIL.test(email)) fail(400, `Signer ${i + 1} email does not look like an email address`);
    return { position: i, name, role, email: email || null };
  });
}
const ordered = (signers) => [...signers].sort((a, b) => Number(a.position) - Number(b.position) || Number(a.id || 0) - Number(b.id || 0));
// The signer whose turn it is: the first one, in order, who has not signed. null = everyone signed.
export const nextPending = (signers) => ordered(signers).find((s) => s.status !== 'signed') || null;
export const allSigned = (signers) => signers.length > 0 && signers.every((s) => s.status === 'signed');
// "Ann", "Ann and Bob", "Ann, Bob and Cy", clipped to the contract's signer_name column.
export function joinNames(names) {
  const n = names.filter(Boolean);
  const s = n.length <= 1 ? (n[0] || '') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
  return s.slice(0, 120);
}
export const who = (s) => (s.role ? `${s.name} (${s.role})` : s.name);

// ---------- signers (D-A1-144) ----------
const pub = (s) => ({ id: Number(s.id), position: Number(s.position), role: s.role || '', name: s.name, email: s.email || '', status: s.status, signed_at: s.signed_at, sign_method: s.sign_method || '', has_signature: !!s.signature_png });
export async function hasSigners(db, scope, contractId) {
  return !!(await (db || { get: one }).get('SELECT 1 AS x FROM crm_contract_signers WHERE contract_id=? AND workspace_id=? AND project_id=? LIMIT 1', [contractId, scope.workspaceId, scope.projectId]));
}
// True when files of the contract must stay as they are: a signer already signed, or a signer's link is open.
export async function filesLocked(db, scope, contractId) {
  const signed = await db.get("SELECT 1 AS x FROM crm_contract_signers WHERE contract_id=? AND workspace_id=? AND project_id=? AND status='signed' LIMIT 1", [contractId, scope.workspaceId, scope.projectId]);
  if (signed) return true;
  return !!(await db.get('SELECT 1 AS x FROM crm_contract_links WHERE contract_id=? AND workspace_id=? AND project_id=? AND signer_id IS NOT NULL AND revoked_at IS NULL AND expires_at > NOW(3) LIMIT 1', [contractId, scope.workspaceId, scope.projectId]));
}
async function rowsOf(db, scope, contractId, lock = false) {
  return db.all(`SELECT * FROM crm_contract_signers WHERE contract_id=? AND workspace_id=? AND project_id=? ORDER BY position, id${lock ? ' FOR UPDATE' : ''}`, [contractId, scope.workspaceId, scope.projectId]);
}
export async function listSigners(scope, contractId) {
  return (await rowsOf({ all: q }, scope, idOf(contractId, 'Contract'))).map(pub);
}
// Replaces the list on a draft contract. Refused once anyone signed or while a signer's link is still open (turn the links off first).
export async function saveSigners(scope, input) {
  // Flag off: only a contract that already has signer rows can still be changed (so it can come back to one signer); no contract gets its first signer.
  if (!config.crm.docMultiSigner && !(await hasSigners(null, scope, idOf(input.contract_id, 'Contract')))) off();
  await team.requirePerm(scope, 'documents.edit', 'Setting the signers of a contract');
  const list = signersOf(input);
  return tx(async (db) => {
    const k = await db.get('SELECT id, title, status, declined_at FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
    if (!k) fail(404, 'Contract not found');
    if (k.status !== 'draft' || k.declined_at) fail(409, 'Only an open draft contract can change its signers');
    const old = await rowsOf(db, scope, k.id, true);
    if (old.some((s) => s.status === 'signed')) fail(409, 'Someone already signed, so the signers stay as they are. Void it and make a new contract to change them.');
    const open = await db.get('SELECT COUNT(*) AS n FROM crm_contract_links WHERE contract_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL AND expires_at > NOW(3)', [k.id, scope.workspaceId, scope.projectId]);
    if (Number(open.n)) fail(409, 'Turn off the signing links first, then change the signers and make new links.');
    await db.run('DELETE FROM crm_contract_signers WHERE contract_id=? AND workspace_id=? AND project_id=?', [k.id, scope.workspaceId, scope.projectId]);
    for (const s of list) await db.run('INSERT INTO crm_contract_signers (workspace_id, project_id, contract_id, position, role, name, email, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, k.id, s.position, s.role, s.name, s.email, scope.userId ?? null]);
    await activity(db, scope, 'contract.signers_set', k.id, list.length ? `${k.title}: ${list.map(who).join(', ')}`.slice(0, 500) : `${k.title}: one signer again`);
    return { contract_id: Number(k.id), signers: list.length };
  });
}
// One link per signer who has not signed yet. The links are returned once (never stored, only their hash) for staff to send themselves.
export async function makeSignerLinks(scope, input) {
  if (!config.crm.docMultiSigner && !(await hasSigners(null, scope, idOf(input.contract_id, 'Contract')))) off(); // rows already made keep working with the flag off
  await team.requirePerm(scope, 'documents.edit', 'Making signing links');
  const { getSettings, MAX_EXPIRY_DAYS } = await import('./contract-w63.js');
  const peek = await one('SELECT id, template_id FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Contract not found');
  const settings = await getSettings(scope);
  const tpl = peek.template_id ? await one('SELECT expiry_days FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [peek.template_id, scope.workspaceId, scope.projectId]) : null;
  let days = Number(input.days ?? tpl?.expiry_days ?? settings.expiry_days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) days = Number(settings.expiry_days) || 14;
  return tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.id, scope.workspaceId, scope.projectId]);
    if (k.status !== 'draft' || k.declined_at) fail(409, `This contract is ${k.declined_at ? 'declined' : k.status}; no links are made`);
    const signers = await rowsOf(db, scope, k.id, true);
    if (!signers.length) fail(400, 'Add the signers first');
    const pending = signers.filter((s) => s.status !== 'signed');
    await db.run('UPDATE crm_contracts SET sent_at=NOW(3), expires_at=DATE_ADD(NOW(3), INTERVAL ? DAY), expiry_warned_at=NULL WHERE id=? AND workspace_id=? AND project_id=?', [days, k.id, scope.workspaceId, scope.projectId]);
    const links = [];
    for (const s of pending) {
      const token = newHexToken();
      await db.run('INSERT INTO crm_contract_links (workspace_id, project_id, contract_id, token_hash, token_hint, channel, expires_at, created_by, signer_id) SELECT workspace_id, project_id, id, ?, ?, ?, expires_at, ?, ? FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?',
        [hashToken(token), tokenHint(token), 'link', scope.userId ?? null, s.id, k.id, scope.workspaceId, scope.projectId]);
      links.push({ signer_id: Number(s.id), name: s.name, role: s.role || '', position: Number(s.position), link: `${config.appUrl}/ct/${token}` });
    }
    const fresh = await db.get('SELECT expires_at FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [k.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'contract.sent', k.id, `${k.title}: signing links made for ${links.length} signer(s)`);
    await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'sent', document_type: 'contract', document_id: Number(k.id), title: k.title });
    return { contract_id: Number(k.id), links, expires_on: new Date(fresh.expires_at).toISOString().slice(0, 10) };
  });
}
// What the signer's own page shows about the order. f is findLink's result for a link that has a signer.
export async function signerView(k, link) {
  const scope = { workspaceId: k.workspace_id, projectId: k.project_id };
  const rows = await rowsOf({ all: q }, scope, k.id);
  const me = rows.find((s) => Number(s.id) === Number(link.signer_id));
  if (!me) return { missing: true };
  const next = nextPending(rows);
  return {
    name: me.name, role: me.role || '', status: me.status, signed_at: me.signed_at, number: rows.indexOf(me) + 1, of: rows.length,
    turn: me.status !== 'signed' && !!next && Number(next.id) === Number(me.id), waiting_for: next && Number(next.id) !== Number(me.id) ? who(next) : '',
    others: rows.filter((s) => s !== me).map((s) => ({ who: who(s), signed: s.status === 'signed' })),
  };
}
// A signer signs from their own link. Same checks as one signer (state, link, expiry, the document fingerprint), plus the order.
// When the last signer signs, the contract becomes signed and everything that follows a signing runs (team alert, contract invoice).
export async function signAsSigner(f, input, { ip = '', userAgent = '' } = {}) {
  const { ipHash, contractBytes } = await import('./contracts.js');
  const { methodFor, alertSigned } = await import('./contract-w63.js');
  if (!truthy(input.agree)) fail(400, 'Tick "I agree" to sign.');
  const typed = str(input.typed_name, { max: 120, min: 2, label: 'Typed name' });
  const email = str(input.signer_email, { max: 190, label: 'Signer email' });
  if (email && !EMAIL.test(email)) fail(400, 'Signer email does not look like an email address');
  const scope = { workspaceId: f.contract.workspace_id, projectId: f.contract.project_id, userId: null };
  const hasPng = typeof input.png === 'string' && input.png.trim() !== '';
  const method = methodFor(f.contract.sign_modes, hasPng);
  const png = hasPng ? parseSignaturePng(input.png) : null;
  const bytes = await contractBytes(scope, f.contract);
  const out = await tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [f.contract.id, scope.workspaceId, scope.projectId]);
    if (k.status === 'signed') fail(409, 'This contract is already signed.');
    if (k.status === 'void') fail(410, 'This contract was voided.');
    if (k.declined_at) fail(409, 'This contract was declined, so it cannot be signed.');
    const l = await db.get('SELECT revoked_at, signer_id, (expires_at <= NOW(3)) AS is_expired FROM crm_contract_links WHERE id=? AND contract_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [f.link.id, k.id, scope.workspaceId, scope.projectId]);
    if (!l || l.revoked_at) fail(410, 'This signing link was turned off. Ask the sender for a new one.');
    if (Number(l.is_expired)) fail(410, 'This signing link has expired. Ask the sender for a new one.');
    const rows = await rowsOf(db, scope, k.id, true);
    const me = rows.find((s) => Number(s.id) === Number(l.signer_id));
    if (!me) fail(410, 'This signing link is no longer in use. Ask the sender for a new one.');
    if (me.status === 'signed') fail(409, 'You already signed this contract.');
    const next = nextPending(rows);
    if (!next || Number(next.id) !== Number(me.id)) fail(409, `${who(next)} signs first. You can sign once they have.`);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== k.doc_sha256) fail(409, 'The contract changed since it was prepared. Ask the sender for a new one.');
    const at = new Date(Math.floor(Date.now() / 1000) * 1000);
    await db.run("UPDATE crm_contract_signers SET status='signed', typed_name=?, email=COALESCE(?, email), signature_png=?, sign_method=?, ip_hash=?, user_agent=?, signed_at=? WHERE id=? AND contract_id=? AND workspace_id=? AND project_id=?",
      [typed, email || null, png, `${method}_link`, ipHash(ip), String(userAgent || '').slice(0, 255), toMysql(at), me.id, k.id, scope.workspaceId, scope.projectId]);
    const done = rows.every((s) => Number(s.id) === Number(me.id) || s.status === 'signed');
    if (!done) {
      await activity(db, scope, 'contract.signer_signed', k.id, `${k.title} signed by ${typed} as ${me.role || `signer ${rows.indexOf(me) + 1}`}`);
      return { id: Number(k.id), status: 'draft', signer_status: 'signed', signed_at: at.toISOString(), doc_sha256: k.doc_sha256, title: k.title, complete: false };
    }
    const names = rows.map((s) => (Number(s.id) === Number(me.id) ? typed : s.typed_name || s.name));
    const firstEmail = rows.map((s) => (Number(s.id) === Number(me.id) ? (email || s.email) : s.email)).find(Boolean) || null;
    await db.run("UPDATE crm_contracts SET status='signed', signer_name=?, signer_email=?, signer_ip_hash=?, signer_user_agent=?, signature_png=?, sign_method=?, signed_at=? WHERE id=? AND workspace_id=? AND project_id=?",
      [joinNames(names), firstEmail, ipHash(ip), String(userAgent || '').slice(0, 255), png, `${method}_link`, toMysql(at), k.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'contract.signed', k.id, `${k.title} signed by ${joinNames(names)} (${rows.length} signers)`);
    await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'signed', document_type: 'contract', document_id: Number(k.id), title: k.title });
    return { id: Number(k.id), status: 'signed', signer_status: 'signed', signed_at: at.toISOString(), doc_sha256: k.doc_sha256, title: k.title, complete: true };
  });
  if (!out.complete) { const { title: _t, complete: _c, ...rest } = out; return rest; }
  await alertSigned(null, scope, { id: out.id, title: out.title }); // never fails the signing
  const billing = await (await import('./pay-contract-w61.js')).onContractSigned(scope, out.id); // W6.1 D-A6-011: never fails the signing
  const { title: _t, complete: _c, ...rest } = out;
  return billing.invoice_id ? { ...rest, invoice_id: billing.invoice_id } : rest;
}
// The certificate's per-signer rows (no IP, no picture bytes in JSON). [] for a one-signer contract.
export async function certificateSigners(scope, contractId, { withPng = false } = {}) {
  const rows = await rowsOf({ all: q }, scope, contractId);
  return rows.map((s) => ({ position: Number(s.position), role: s.role || '', name: s.name, typed_name: s.typed_name || '', email: s.email || '', signed_at: s.signed_at ? new Date(s.signed_at).toISOString() : null, sign_method: s.sign_method || '', ip_hash: s.ip_hash || '', user_agent: s.user_agent || '', ...(withPng ? { signature_png: s.signature_png ? Buffer.from(s.signature_png) : null } : {}) }));
}

// ---------- GHL-195: pay the contract's invoice right after signing ----------
// A customer link to the invoice the signing just made (issued by W6.1 onContractSigned). '' when the flag is off or there is no invoice.
export async function payPathAfterSigning(scope, invoiceId) {
  if (!config.crm.contractPayNow || !invoiceId) return '';
  try {
    const d = await one("SELECT id, status FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind='invoice'", [invoiceId, scope.workspaceId, scope.projectId]);
    if (!d || !['issued', 'partial'].includes(d.status)) return '';
    const { mintLink } = await import('./public-links.js');
    return `/d/${await mintLink(scope, 'document', d.id, { source: 'contract' })}`;
  } catch (e) { console.error('contract pay link failed:', e.message); return ''; } // the signing stands either way
}

// ---------- D-A1-146: activity timeline ----------
const LABELS = {
  'contract.created': 'Prepared', 'contract.sent': 'Sent', 'contract.signed': 'Signed', 'contract.signer_signed': 'Signed by one signer', 'contract.declined': 'Declined',
  'contract.voided': 'Voided', 'contract.links_revoked': 'Links turned off', 'contract.expiry_warned': 'Expiry warning', 'contract.signers_set': 'Signers set',
};
export async function contractTimeline(scope, contractId) {
  if (!config.crm.docTimeline) return [];
  const id = idOf(contractId, 'Contract');
  const k = await one('SELECT id FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Contract not found');
  const acts = await q("SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? AND entity_id=? AND action LIKE 'contract.%' ORDER BY id LIMIT 200", [scope.workspaceId, scope.projectId, id]);
  const views = await q(`SELECT l.token_hint, l.channel, l.first_viewed_at, l.view_count, s.name AS signer_name, s.role AS signer_role FROM crm_contract_links l
    LEFT JOIN crm_contract_signers s ON s.id=l.signer_id AND s.workspace_id=l.workspace_id AND s.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.contract_id=? AND l.first_viewed_at IS NOT NULL ORDER BY l.id LIMIT 50`, [scope.workspaceId, scope.projectId, id]);
  const out = acts.filter((a) => LABELS[a.action]).map((a) => ({ at: new Date(a.created_at).toISOString(), what: LABELS[a.action], detail: a.detail }));
  for (const v of views) out.push({ at: new Date(v.first_viewed_at).toISOString(), what: 'Opened', detail: `${v.signer_name ? `${who({ name: v.signer_name, role: v.signer_role })}, ` : ''}link ...${v.token_hint} (${v.channel}), opened ${Number(v.view_count)} time(s)` });
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

// ---------- D-A1-149: share a template with another project ----------
export async function shareTemplate(scope, input) {
  if (!config.crm.docTemplateShare) off();
  const t = await one('SELECT * FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  const to = await one('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [idOf(input.to_project_id, 'Project'), scope.workspaceId]);
  if (!to) fail(404, 'Project not found');
  if (Number(to.id) === Number(scope.projectId)) fail(400, 'Pick another project. To copy it here, use Copy.');
  const target = { workspaceId: scope.workspaceId, projectId: Number(to.id), userId: scope.userId ?? null };
  const { checkTemplateBlocks } = await import('./contract-w63.js');
  await checkTemplateBlocks(target, t.body); // a {{block:Name}} the other project's library lacks is refused now, with its name
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_contract_templates (workspace_id, project_id, name, category, body, sign_modes, expiry_days, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [target.workspaceId, target.projectId, t.name, t.category, t.body, t.sign_modes, t.expiry_days, scope.userId ?? null]);
    await activity(db, target, 'contract_template.shared', Number(r.insertId), `${t.name} (from template ${t.id} of another project)`);
    await activity(db, scope, 'contract_template.shared', Number(t.id), `${t.name} copied to ${String(to.name).slice(0, 80)}`);
    return { id: Number(r.insertId), project_id: Number(to.id), project_name: to.name };
  });
}
