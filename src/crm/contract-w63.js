// W6.3 documents and contracts: sending a contract for signature by email, by text or as a link; the signer's own page; signing
// defaults and wording; staff alerts and the expiry warning; files on a template or a contract; the content library; deal tokens.
// The contract itself (templates, PDFs, certificate, in-person signing) stays in src/crm/contracts.js.
//
// The signing link
//   A link is 32 random hex characters (128 bits), shown ONCE (or sitting in the message that carries it); only its SHA-256 is stored
//   (crm_contract_links, the same hashing every public link here uses). It expires (the template's days, else the project's default, else 14)
//   and can be turned off. It opens exactly one contract: the lookup is by the token's hash alone and the contract is read with the
//   workspace and project written on the link row, so a signer can reach nothing else. An unknown, malformed or turned-off token and an
//   expired one all answer with a page that says only that the link does not work.
// Sending
//   Email goes through the same gate invoices use (the workspace's Outbound email switch, then the crm_doc_email job). A text is drafted in the
//   contact's thread and goes through the text gate (CRM_TWILIO_ENABLED and a connection), so until both exist it stays a draft. A contact who
//   opted out of a channel is never written to. Nothing is sent to anyone by being saved, previewed or tested.
// Who: sending, files on a contract and turning links off need documents.edit; settings, the library and template files are owner/admin
//   (the tool page enforces that with its admin set); reading needs documents.view.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { enqueue } from '../jobs.js';
import { tx, fail, str, idOf, activity } from './store.js';
import * as team from '../field/team.js';
import * as files from '../field/files.js';
import { money } from '../field/store.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { uploadOf, checkUpload, downloadHeaders } from './pay-attach-w61.js';
import { notify, managers } from './notifications.js';
import { fill } from './pay-prefs.js';
import { DOC_EMAIL_JOB, outboundEmailOn, OFF_DETAIL } from './doc-email.js';
import { emitEvent } from './events.js';

export const TOKEN = /^[a-f0-9]{32}$/;
export const SIGN_MODES = ['draw', 'type'];
export const CHANNELS = ['email', 'sms', 'link'];
export const MAX_EXPIRY_DAYS = 90;
export const FILE_MAX_COUNT = 5;
export const VARS = ['first_name', 'title', 'business', 'link', 'expires'];
export const BUILTIN = {
  email_subject: 'Please sign: {title}',
  email_body: 'Hello {first_name},\n\n{business} sent you "{title}" to sign. Open it here, read it and sign on your phone or computer:\n{link}\n\nThe link works until {expires}.\n\nThank you,\n{business}',
  sms_body: '{first_name}, {business} sent you "{title}" to sign. Open it here: {link}',
  warn_subject: 'Reminder: {title} expires {expires}',
  warn_body: 'Hello {first_name},\n\nThe link to sign "{title}" stops working on {expires}. Open it here:\n{link}\n\nThank you,\n{business}',
};
const DEFAULTS = { sign_modes: 'draw,type', expiry_days: 14, expiry_warn_days: 2, notify_received: 1, notify_signed: 1, alert_user_ids: '', email_subject: '', email_body: '', sms_body: '', warn_subject: '', warn_body: '', redirect_url: '' };
const yes = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);

// ---------- pure ----------
// "draw,type" / ["type"] / "both" -> 'draw,type' | 'draw' | 'type'. An empty or unknown list is refused (a contract must be signable).
export function normalizeModes(v) {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/);
  const list = raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean).flatMap((x) => (x === 'both' ? SIGN_MODES : [x]));
  const bad = list.find((x) => !SIGN_MODES.includes(x));
  if (bad) fail(400, `"${bad}" is not a signature type. Use draw, type or both.`);
  const set = SIGN_MODES.filter((m) => list.includes(m));
  if (!set.length) fail(400, 'Allow at least one signature type (draw or type).');
  return set.join(',');
}
export const modesOf = (s) => String(s || 'draw,type').split(',').filter((m) => SIGN_MODES.includes(m));
// W6.4 D-A1-136: why the signer declined. A fixed list, so the reason stored is always one of these keys.
export const DECLINE_LABELS = { price: 'The price', terms: 'The terms', scope: 'The work or what is included', not_needed: 'I no longer need this', other: 'Something else' };
export const DECLINE_REASONS = Object.keys(DECLINE_LABELS);
// W6.4 D-A1-147: where the signer goes after signing. Blank = the signed page stays. Only a web address (http or https), never a script or a file.
export function validRedirectUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.length > 500) fail(400, 'The redirect address is longer than 500 characters');
  let u = null;
  try { u = new URL(s); } catch { u = null; }
  if (!u) fail(400, 'The redirect address must be a full web address starting with https://');
  if (!['https:', 'http:'].includes(u.protocol)) fail(400, 'The redirect address must start with https:// or http://');
  return u.href;
}
// What a signature must carry. Returns the method ('draw' | 'type') or throws a plain 400. A drawn signature needs a picture; a typed
// one must not pretend to be drawn. Both always need the typed name (it is on the certificate).
export function methodFor(modes, hasPng) {
  const allowed = modesOf(modes);
  if (hasPng) { if (!allowed.includes('draw')) fail(400, 'This contract is signed by typing your name. Drawing is turned off.'); return 'draw'; }
  if (!allowed.includes('type')) fail(400, 'Draw your signature to sign this contract.');
  return 'type';
}
export function composeText(settings, kind, vars) {
  const pick = (k) => (String(settings?.[k] || '').trim() ? settings[k] : BUILTIN[k]);
  const clean = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v ?? '').replace(/\{|\}/g, '')])); // a value never opens a marker of its own
  if (kind === 'sms') return fill(pick('sms_body'), clean).replace(/\s+/g, ' ').trim().slice(0, 600);
  const [s, b] = kind === 'warn' ? ['warn_subject', 'warn_body'] : ['email_subject', 'email_body'];
  return { subject: fill(pick(s), clean).replace(/[\r\n]+/g, ' ').slice(0, 200), text: fill(pick(b), clean).slice(0, 10000) };
}
export const blockNames = (body) => [...String(body ?? '').matchAll(/\{\{\s*block:([A-Za-z0-9][A-Za-z0-9 _-]{0,79}?)\s*\}\}/g)].map((m) => m[1].trim());
// Deal tokens: {{deal.title}} {{deal.value}} {{deal.stage}} {{deal.id}} with an optional | default: "text". A value that itself holds braces is
// defanged ({{ becomes { {) so a deal named "{{custom.x}}" prints those characters and never reaches the merge pass after this one.
export function fillDeal(text, vars) {
  return String(text ?? '').replace(/\{\{\s*deal\.(title|value|stage|id)\s*(?:\|\s*default\s*:\s*(?:"([^"{}]{0,200})"|'([^'{}]{0,200})'))?\s*\}\}/g, (_, key, d1, d2) => {
    const v = vars && vars[key] != null && String(vars[key]) !== '' ? String(vars[key]) : (d1 ?? d2 ?? '');
    return v.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }');
  });
}

// ---------- settings ----------
export async function getSettings(scope) {
  const r = await one('SELECT * FROM crm_doc_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return { ...DEFAULTS, ...(r || {}), email_body: r?.email_body || '', warn_body: r?.warn_body || '' };
}
export async function saveSettings(scope, input) {
  const modes = normalizeModes(input.sign_modes ?? DEFAULTS.sign_modes);
  const days = Number(input.expiry_days ?? DEFAULTS.expiry_days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) fail(400, `Links work for 1 to ${MAX_EXPIRY_DAYS} days`);
  const warn = Number(input.expiry_warn_days ?? DEFAULTS.expiry_warn_days);
  if (!Number.isInteger(warn) || warn < 0 || warn > 14) fail(400, 'The expiry warning goes out 0 to 14 days before (0 = off)');
  const ids = [...new Set((Array.isArray(input.alert_user_ids) ? input.alert_user_ids : String(input.alert_user_ids ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const valid = ids.length ? (await q(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, ...ids])).map((r) => Number(r.id)) : [];
  if (valid.length !== ids.length) fail(400, 'Pick people who are on this workspace');
  const text = { email_subject: str(input.email_subject, { max: 200, label: 'Email subject' }), email_body: str(input.email_body, { max: 4000, label: 'Email message' }), sms_body: str(input.sms_body, { max: 500, label: 'Text message' }), warn_subject: str(input.warn_subject, { max: 200, label: 'Warning subject' }), warn_body: str(input.warn_body, { max: 4000, label: 'Warning message' }) };
  const redirect = validRedirectUrl(input.redirect_url);
  const row = [scope.projectId, scope.workspaceId, modes, days, warn, yes(input.notify_received ?? 1), yes(input.notify_signed ?? 1), valid.join(','), text.email_subject, text.email_body, text.sms_body, text.warn_subject, text.warn_body, redirect];
  await q(`INSERT INTO crm_doc_settings (project_id, workspace_id, sign_modes, expiry_days, expiry_warn_days, notify_received, notify_signed, alert_user_ids, email_subject, email_body, sms_body, warn_subject, warn_body, redirect_url) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE sign_modes=VALUES(sign_modes), expiry_days=VALUES(expiry_days), expiry_warn_days=VALUES(expiry_warn_days), notify_received=VALUES(notify_received), notify_signed=VALUES(notify_signed), alert_user_ids=VALUES(alert_user_ids),
    email_subject=VALUES(email_subject), email_body=VALUES(email_body), sms_body=VALUES(sms_body), warn_subject=VALUES(warn_subject), warn_body=VALUES(warn_body), redirect_url=VALUES(redirect_url), updated_at=CURRENT_TIMESTAMP(3)`, row);
  return { saved: true, sign_modes: modes, expiry_days: days };
}

// ---------- content library ----------
export async function listBlocks(scope, { archived = false } = {}) {
  return q(`SELECT id, name, body, archived_at, updated_at FROM crm_content_blocks WHERE workspace_id=? AND project_id=?${archived ? '' : ' AND archived_at IS NULL'} ORDER BY name LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
export async function saveBlock(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Block name' });
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(name)) fail(400, 'A block name uses letters, digits, spaces, dashes and underscores');
  const body = str(input.body, { max: 5000, min: 1, label: 'Block text' });
  if (/\{\{\s*block:/i.test(body)) fail(400, 'A block cannot hold another block');
  const archive = yes(input.archived);
  try {
    if (input.block_id) {
      const r = await q('UPDATE crm_content_blocks SET name=?, body=?, archived_at=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, body, archive ? new Date() : null, idOf(input.block_id, 'Block'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Block not found');
      return { id: Number(input.block_id) };
    }
    const n = Number((await one('SELECT COUNT(*) AS n FROM crm_content_blocks WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 200) fail(400, 'Use up to 200 blocks');
    const r = await q('INSERT INTO crm_content_blocks (workspace_id, project_id, name, body, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, body, scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A block with this name exists'); throw e; }
}
// Replaces every {{block:Name}} with the block's text, once (a block cannot hold another). A name with no live block is refused, never left in.
export async function expandBlocks(db, scope, body) {
  const names = [...new Set(blockNames(body))];
  if (!names.length) return String(body ?? '');
  const rows = await db.all(`SELECT name, body FROM crm_content_blocks WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND name IN (${names.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...names]);
  const by = new Map(rows.map((r) => [String(r.name).toLowerCase(), r.body]));
  const out = String(body).replace(/\{\{\s*block:([A-Za-z0-9][A-Za-z0-9 _-]{0,79}?)\s*\}\}/g, (_, n) => {
    const b = by.get(n.trim().toLowerCase());
    if (b == null) fail(409, `The library has no block called "${n.trim()}". Add it on the Library tab or take the marker out of the template.`);
    return b;
  });
  if (out.length > 50000) fail(400, 'With its blocks the contract is longer than 50000 characters');
  return out;
}
export async function checkTemplateBlocks(scope, body) {
  const names = [...new Set(blockNames(body))];
  if (!names.length) return;
  const rows = await q(`SELECT name FROM crm_content_blocks WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND name IN (${names.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...names]);
  const have = new Set(rows.map((r) => String(r.name).toLowerCase()));
  const miss = names.filter((n) => !have.has(n.toLowerCase()));
  if (miss.length) fail(400, `The library has no block called "${miss[0]}". Add it on the Library tab first.`);
}

// ---------- deal tokens ----------
export async function dealVarsFor(db, scope, contactId, opportunityId) {
  let opp = null;
  if (opportunityId) {
    opp = await db.get('SELECT o.id, o.title, o.amount_cents, o.stage_id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.archived_at IS NULL', [idOf(opportunityId, 'Deal'), scope.workspaceId, scope.projectId, contactId]);
    if (!opp) fail(404, 'Deal not found for this contact');
  } else if (contactId) {
    const all = await db.all('SELECT o.id, o.title, o.amount_cents, o.stage_id FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.archived_at IS NULL AND o.status=? ORDER BY o.id DESC LIMIT 2', [scope.workspaceId, scope.projectId, contactId, 'open']);
    if (all.length === 1) opp = all[0]; // the contact's one open deal
  }
  if (!opp) return { id: null, vars: null };
  const st = await db.get('SELECT s.name FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [opp.stage_id, scope.workspaceId, scope.projectId]);
  return { id: Number(opp.id), vars: { title: opp.title, value: money(opp.amount_cents), stage: st?.name || '', id: String(opp.id) } };
}

// ---------- files on a template or a contract ----------
const OWNERS = ['template', 'contract'];
export async function listFiles(scope, ownerKind, ownerId) {
  if (!OWNERS.includes(ownerKind)) fail(400, 'Choose template or contract');
  return q('SELECT id, filename, mime, bytes, created_at FROM crm_contract_files WHERE workspace_id=? AND project_id=? AND owner_kind=? AND owner_id=? ORDER BY id', [scope.workspaceId, scope.projectId, ownerKind, idOf(ownerId, 'Owner')]);
}
export async function addFile(scope, input) {
  const ownerKind = input.template_id ? 'template' : input.contract_id ? 'contract' : fail(400, 'Choose a template or a contract');
  const up = uploadOf(input);
  const { mime, safe } = checkUpload(up, { what: 'file' });
  const put = await files.putBytes(scope, up.buffer);
  return tx(async (db) => {
    let ownerId;
    if (ownerKind === 'template') {
      const t = await db.get('SELECT id FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
      if (!t) fail(404, 'Template not found');
      ownerId = t.id;
    } else {
      const k = await db.get('SELECT id, status FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
      if (!k) fail(404, 'Contract not found');
      if (k.status !== 'draft') fail(409, 'Only a contract that is not signed or voided can take new files');
      if (await (await import('./contract-signers-w64d.js')).filesLocked(db, scope, k.id)) fail(409, 'A signer already signed or has an open link, so the files stay as they are. Turn off the links first.'); // lane A D-A1-144
      ownerId = k.id;
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_contract_files WHERE workspace_id=? AND project_id=? AND owner_kind=? AND owner_id=?', [scope.workspaceId, scope.projectId, ownerKind, ownerId])).n);
    if (n >= FILE_MAX_COUNT) fail(409, `Use up to ${FILE_MAX_COUNT} files on one ${ownerKind}`);
    const r = await db.run('INSERT INTO crm_contract_files (workspace_id, project_id, owner_kind, owner_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, ownerKind, ownerId, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    await activity(db, scope, `contract_${ownerKind}.file_added`, ownerId, safe);
    return { id: Number(r.insertId), owner_kind: ownerKind, owner_id: Number(ownerId), filename: safe, bytes: put.size_bytes };
  });
}
export async function removeFile(scope, input) {
  return tx(async (db) => {
    const f = await db.get('SELECT * FROM crm_contract_files WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.file_id, 'File'), scope.workspaceId, scope.projectId]);
    if (!f || (input.expect && f.owner_kind !== input.expect)) fail(404, 'File not found');
    if (f.owner_kind === 'contract') {
      const k = await db.get('SELECT status FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [f.owner_id, scope.workspaceId, scope.projectId]);
      if (k && k.status !== 'draft') fail(409, 'A signed or voided contract keeps the files it was sent with');
      if (k && await (await import('./contract-signers-w64d.js')).filesLocked(db, scope, f.owner_id)) fail(409, 'A signer already signed or has an open link, so the files stay as they are. Turn off the links first.'); // lane A D-A1-144
    }
    await db.run('DELETE FROM crm_contract_files WHERE id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    await activity(db, scope, `contract_${f.owner_kind}.file_removed`, f.owner_id, f.filename);
    return { removed: true, id: Number(f.id), owner_kind: f.owner_kind };
  });
}
export async function copyTemplateFiles(db, scope, templateId, contractId) {
  const rows = await db.all("SELECT filename, mime, bytes, sha256, storage_key FROM crm_contract_files WHERE workspace_id=? AND project_id=? AND owner_kind='template' AND owner_id=? ORDER BY id", [scope.workspaceId, scope.projectId, templateId]);
  for (const f of rows) await db.run("INSERT INTO crm_contract_files (workspace_id, project_id, owner_kind, owner_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,'contract',?,?,?,?,?,?,?)", [scope.workspaceId, scope.projectId, contractId, f.filename, f.mime, f.bytes, f.sha256, f.storage_key, scope.userId ?? null]);
  return rows.length;
}
async function bytesOf(row) {
  const buffer = await files.readLocal(row.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: row.filename, mime: row.mime };
}
export async function readFile(scope, fileId) {
  const f = await one('SELECT * FROM crm_contract_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  return bytesOf(f);
}
// The signer's download: the file must belong to exactly the contract the link opened.
export async function publicFile(contract, fileId) {
  const id = Number(fileId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const f = await one("SELECT * FROM crm_contract_files WHERE id=? AND owner_kind='contract' AND owner_id=? AND workspace_id=? AND project_id=?", [id, contract.id, contract.workspace_id, contract.project_id]);
  return f ? bytesOf(f) : null;
}
export { downloadHeaders };

// ---------- links ----------
export async function findLink(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const l = await one('SELECT *, (expires_at <= NOW(3)) AS is_expired FROM crm_contract_links WHERE token_hash=?', [hashToken(token)]);
  if (!l) return null;
  const k = await one('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [l.contract_id, l.workspace_id, l.project_id]);
  if (!k) return null;
  const state = k.status === 'signed' ? 'signed' : k.status === 'void' ? 'void' : k.declined_at ? 'declined' : l.revoked_at ? 'revoked' : Number(l.is_expired) ? 'expired' : 'ok';
  return { link: l, contract: k, state };
}
export async function listLinks(scope, contractId) {
  return q('SELECT id, token_hint, channel, expires_at, revoked_at, first_viewed_at, view_count, created_at, (expires_at <= NOW(3)) AS is_expired FROM crm_contract_links WHERE workspace_id=? AND project_id=? AND contract_id=? ORDER BY id DESC LIMIT 50', [scope.workspaceId, scope.projectId, idOf(contractId, 'Contract')]);
}
export async function revokeLinks(scope, input) {
  await team.requirePerm(scope, 'documents.edit', 'Turning off a signing link');
  const k = await one('SELECT id FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Contract not found');
  const r = await q('UPDATE crm_contract_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND contract_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.projectId, k.id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'contract.links_revoked',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, k.id, `${r.affectedRows} link(s) turned off`]);
  return { id: Number(k.id), revoked: r.affectedRows };
}
async function mint(db, scope, k, channel) {
  const token = newHexToken();
  await db.run('INSERT INTO crm_contract_links (workspace_id, project_id, contract_id, token_hash, token_hint, channel, expires_at, created_by) SELECT workspace_id, project_id, id, ?, ?, ?, expires_at, ? FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?',
    [hashToken(token), tokenHint(token), channel, scope.userId ?? null, k.id, scope.workspaceId, scope.projectId]);
  return token;
}
const linkUrl = (token) => `${config.appUrl}/ct/${token}`;

// ---------- staff alerts ----------
async function alertStaff(db, scope, k, kind) {
  try {
    const s = await getSettings(scope);
    if (kind === 'viewed' && !Number(s.notify_received)) return 0;
    if (kind === 'signed' && !Number(s.notify_signed)) return 0;
    // a decline is always told to the team: the sender has to act on it
    const chosen = String(s.alert_user_ids || '').split(',').map(Number).filter((n) => n > 0);
    const ids = chosen.length ? chosen : await managers(scope.workspaceId, db);
    const title = kind === 'signed' ? `Signed: ${k.title}` : kind === 'declined' ? `Declined: ${k.title}` : kind === 'viewed' ? `Opened by the signer: ${k.title}` : `Signing link expires soon: ${k.title}`;
    const r = await notify(scope, ids, { kind: 'workflow_notification', title, body: '', url: `/crm/contracts?project=${scope.projectId}&contract=${k.id}` }, db ? { db } : {});
    return r.notified;
  } catch (e) { console.error(`contract alert ${kind} failed:`, e.message); return 0; } // an alert never undoes the signing
}
export const alertSigned = (db, scope, k) => alertStaff(db, scope, k, 'signed');

// ---------- sending ----------
async function businessName(scope) {
  const s = await one('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (s?.business_name) return s.business_name;
  return (await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.name || '';
}
const expiresText = (d) => new Date(d).toISOString().slice(0, 10);
async function queueEmail(db, scope, contactId, to, mail) {
  let conv = await db.get("SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel='email' AND workspace_id=?", [scope.projectId, contactId, scope.workspaceId]);
  if (!conv) { const ins = await db.run("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [scope.workspaceId, scope.projectId, contactId]); conv = { id: ins.insertId }; }
  const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,'email','outbound',?,?,?,'queued','')",
    [scope.workspaceId, scope.projectId, conv.id, to, mail.subject.slice(0, 200), mail.text]);
  const id = Number(m.insertId);
  await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [id, mail.subject.slice(0, 200), conv.id, scope.workspaceId]);
  db.after(() => enqueue(DOC_EMAIL_JOB, { key: `mail:${id}`, messageId: id }, { workspaceId: scope.workspaceId, dedupe: true }));
  return id;
}
async function optedOut(scope, contactId, channel) {
  const c = await one('SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?', [contactId, channel, scope.workspaceId]);
  return !!c && (Number(c.suppressed) === 1 || c.status === 'revoked');
}
// The core, with no permission check: a workflow step sends with no user. input: { contract_id, channel, days? }. Returns the facts; `link` is
// present only for channel 'link' (the one time it is shown).
export async function deliver(scope, input) {
  const channel = String(input.channel || '').trim().toLowerCase();
  if (!CHANNELS.includes(channel)) fail(400, 'Send by email, by text, or make a link');
  const peek = await one('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.contract_id, 'Contract'), scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Contract not found');
  if (peek.status !== 'draft') fail(409, `This contract is ${peek.status}; it is not sent again`);
  if (await (await import('./contract-signers-w64d.js')).hasSigners(null, scope, peek.id)) fail(409, 'This contract has several signers. Make each signer\'s own link under Signers.'); // lane A D-A1-144 (only a contract with signers)
  let contact = null; let to = '';
  if (channel !== 'link') {
    if (!peek.contact_id) fail(400, 'This contract has no contact to send to. Make it for a contact, or send it as a link.');
    contact = await one('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [peek.contact_id, scope.workspaceId, scope.projectId]);
    if (!contact) fail(404, 'Contact not found');
    if (channel === 'email') {
      to = String(input.to || contact.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) fail(400, 'The contact has no valid email address');
      if (!(await outboundEmailOn(null, scope.workspaceId))) fail(409, OFF_DETAIL);
    } else {
      to = String(contact.phone || '').trim();
      if (!to) fail(400, 'The contact has no phone number');
      const { smsOn, SMS_OFF_DETAIL } = await import('../field/proposals.js');
      if (!smsOn()) fail(409, SMS_OFF_DETAIL);
    }
    if (await optedOut(scope, contact.id, channel)) fail(409, `The customer opted out of ${channel === 'email' ? 'email' : 'texts'}`);
  }
  const settings = await getSettings(scope);
  const tpl = peek.template_id ? await one('SELECT expiry_days FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=?', [peek.template_id, scope.workspaceId, scope.projectId]) : null;
  let days = Number(input.days ?? tpl?.expiry_days ?? settings.expiry_days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) days = Number(settings.expiry_days) || 14;
  const biz = await businessName(scope);
  return tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.id, scope.workspaceId, scope.projectId]);
    if (k.status !== 'draft') fail(409, `This contract is ${k.status}; it is not sent again`);
    await db.run('UPDATE crm_contracts SET sent_at=NOW(3), expires_at=DATE_ADD(NOW(3), INTERVAL ? DAY), expiry_warned_at=NULL WHERE id=? AND workspace_id=?', [days, k.id, scope.workspaceId]);
    const token = await mint(db, scope, k, channel);
    const fresh = await db.get('SELECT expires_at FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [k.id, scope.workspaceId, scope.projectId]);
    const vars = { first_name: String(contact?.name || '').split(/\s+/)[0] || 'there', title: k.title, business: biz || 'Our team', link: linkUrl(token), expires: expiresText(fresh.expires_at) };
    let messageId = null;
    if (channel === 'email') messageId = await queueEmail(db, scope, contact.id, to, composeText(settings, 'email', vars));
    else if (channel === 'sms') {
      const { draftText } = await import('./phone/messages.js'); // dynamic: messages.js imports the CRM store
      messageId = Number(await draftText(db, scope, { id: contact.id, phone: to }, 'sms', composeText(settings, 'sms', vars)));
    }
    await activity(db, scope, 'contract.sent', k.id, channel === 'link' ? `${k.title}: signing link made` : `${k.title}: ${channel === 'email' ? 'emailed' : 'texted'} to ${to}`);
    await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'sent', document_type: 'contract', document_id: Number(k.id), title: k.title });
    return { contract_id: Number(k.id), channel, to: channel === 'link' ? null : to, message_id: messageId, expires_on: vars.expires, ...(channel === 'link' ? { link: linkUrl(token) } : {}) };
  });
}
export async function sendContract(scope, input) {
  await team.requirePerm(scope, 'documents.edit', 'Sending a contract');
  return deliver(scope, input);
}

// ---------- the signer's page ----------
// What the page may show: this contract's own text and files, never another record. Counts a view and alerts the team on the first one.
export async function publicView(token, { count = true } = {}) {
  const f = await findLink(token);
  if (!f) return null;
  const { link, contract: k, state } = f;
  const scope = { workspaceId: k.workspace_id, projectId: k.project_id, userId: null };
  let fl = [];
  if (state === 'ok' || state === 'signed') fl = (await q("SELECT id, filename, mime, bytes FROM crm_contract_files WHERE owner_kind='contract' AND owner_id=? AND workspace_id=? AND project_id=? ORDER BY id", [k.id, k.workspace_id, k.project_id])).map((x) => ({ id: Number(x.id), filename: x.filename, bytes: Number(x.bytes) }));
  if (state === 'ok' && count) {
    const first = !link.first_viewed_at;
    await q('UPDATE crm_contract_links SET view_count=view_count+1, first_viewed_at=COALESCE(first_viewed_at, NOW(3)) WHERE id=? AND workspace_id=?', [link.id, k.workspace_id]);
    if (first) {
      await tx(async (db) => { await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'viewed', document_type: 'contract', document_id: Number(k.id), title: k.title }); });
      await alertStaff(null, scope, k, 'viewed');
    }
  }
  const biz = await businessName(scope);
  const signer = link.signer_id && (state === 'ok' || state === 'signed') ? await (await import('./contract-signers-w64d.js')).signerView(k, link) : null; // lane A D-A1-144: this signer's place in the order
  return {
    state, token, business: biz, ...(signer ? { signer } : {}),
    contract: state === 'ok' || state === 'signed' ? { id: Number(k.id), title: k.title, body: k.body, status: k.status, signer_name: k.signer_name || '', signed_at: k.signed_at, sign_modes: modesOf(k.sign_modes), expires_on: k.expires_at ? expiresText(k.expires_at) : '' } : { title: k.title, id: Number(k.id) },
    files: fl,
  };
}
// The public POST. Validates under a row lock in signCore (state, expiry, the document fingerprint); never trusts anything but the token.
export async function signPublic(token, input, { ip = '', userAgent = '' } = {}) {
  const f = await findLink(token);
  if (!f) fail(404, 'This signing link does not work.');
  if (f.state === 'revoked' || f.state === 'void') fail(410, 'This signing link was turned off. Ask the sender for a new one.');
  if (f.state === 'expired') fail(410, 'This signing link has expired. Ask the sender for a new one.');
  if (f.state === 'signed') fail(409, 'This contract is already signed.');
  if (f.state === 'declined') fail(409, 'This contract was declined, so it cannot be signed.');
  const scope = { workspaceId: f.contract.workspace_id, projectId: f.contract.project_id, userId: null };
  const lane = await import('./contract-signers-w64d.js'); // lane A: D-A1-144 a signer's own link signs their part; GHL-195 pay right after
  const { signCore } = await import('./contracts.js');
  const r = f.link.signer_id ? await lane.signAsSigner(f, input, { ip, userAgent }) : await signCore(scope, { ...input, contract_id: f.contract.id }, { ip, userAgent, via: 'link', linkId: f.link.id });
  const s = await getSettings(scope); // W6.4 D-A1-147: the sender's own page to send the signer to, if one is set
  const payPath = r.invoice_id && !f.link.signer_id ? await lane.payPathAfterSigning(scope, r.invoice_id) : '';
  return { ...r, redirect_url: s.redirect_url || '', ...(payPath ? { pay_path: payPath } : {}) };
}

// W6.4 D-A1-136: the signer declines on their own link, with one reason from the fixed list. The contract stays unsigned, can no longer be
// signed, and the team is told. Nothing is emailed to the signer. Re-checks the state, the link and the contract under a row lock.
export async function declinePublic(token, input) {
  const f = await findLink(token);
  if (!f) fail(404, 'This signing link does not work.');
  if (f.state === 'revoked' || f.state === 'void') fail(410, 'This signing link was turned off. Ask the sender for a new one.');
  if (f.state === 'expired') fail(410, 'This signing link has expired. Ask the sender for a new one.');
  if (f.state === 'signed') fail(409, 'This contract is already signed.');
  if (f.state === 'declined') fail(409, 'You already declined this contract.');
  const reason = String(input?.reason ?? '').trim();
  if (!DECLINE_REASONS.includes(reason)) fail(400, 'Pick the reason you are declining.');
  const scope = { workspaceId: f.contract.workspace_id, projectId: f.contract.project_id, userId: null };
  const out = await tx(async (db) => {
    const l = await db.get('SELECT revoked_at, (expires_at <= NOW(3)) AS is_expired FROM crm_contract_links WHERE id=? AND contract_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [f.link.id, f.contract.id, scope.workspaceId, scope.projectId]);
    if (!l || l.revoked_at) fail(410, 'This signing link was turned off. Ask the sender for a new one.');
    if (Number(l.is_expired)) fail(410, 'This signing link has expired. Ask the sender for a new one.');
    const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [f.contract.id, scope.workspaceId, scope.projectId]);
    if (k.status === 'signed') fail(409, 'This contract is already signed.');
    if (k.status !== 'draft') fail(410, 'This contract is no longer open.');
    if (k.declined_at) fail(409, 'You already declined this contract.');
    await db.run('UPDATE crm_contracts SET declined_at=NOW(3), decline_reason=? WHERE id=? AND workspace_id=? AND project_id=?', [reason, k.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'contract.declined', k.id, `${k.title} declined: ${DECLINE_LABELS[reason]}`);
    await emitEvent(db, scope, 'documents_contracts', k.contact_id ?? null, { status: 'declined', document_type: 'contract', document_id: Number(k.id), title: k.title, reason });
    return { id: Number(k.id), title: k.title };
  });
  await alertStaff(null, scope, { id: out.id, title: out.title }, 'declined'); // never fails the decline
  return { id: out.id, declined: true, reason };
}

// ---------- the expiry warning (run by the hourly payments sweep) ----------
export async function sweepContractExpiry() {
  const rows = await q("SELECT k.id, k.workspace_id, k.project_id, TIMESTAMPDIFF(HOUR, NOW(3), k.expires_at) AS hours_left FROM crm_contracts k WHERE k.status='draft' AND k.sent_at IS NOT NULL AND k.expires_at IS NOT NULL AND k.expiry_warned_at IS NULL AND k.expires_at > NOW(3) AND k.expires_at <= DATE_ADD(NOW(3), INTERVAL 14 DAY) ORDER BY k.id LIMIT 500");
  let warned = 0;
  for (const r of rows) {
    const scope = { workspaceId: r.workspace_id, projectId: r.project_id, userId: null };
    const s = await getSettings(scope);
    const warnDays = Number(s.expiry_warn_days);
    if (!warnDays || Number(r.hours_left) > warnDays * 24) continue;
    warned += await tx(async (db) => {
      const claim = await db.run("UPDATE crm_contracts SET expiry_warned_at=NOW(3) WHERE id=? AND workspace_id=? AND status='draft' AND expiry_warned_at IS NULL", [r.id, r.workspace_id]);
      if (!claim.affectedRows) return 0;
      const k = await db.get('SELECT * FROM crm_contracts WHERE id=? AND workspace_id=? AND project_id=?', [r.id, r.workspace_id, r.project_id]);
      await alertStaff(db, scope, k, 'expiring');
      const contact = k.contact_id ? await db.get('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [k.contact_id, r.workspace_id, r.project_id]) : null;
      const email = String(contact?.email || '').trim().toLowerCase();
      const multi = await (await import('./contract-signers-w64d.js')).hasSigners(db, scope, k.id); // lane A D-A1-144: a one-signer link cannot sign a contract with several signers, so none is emailed
      if (!multi && contact && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && await outboundEmailOn(db, r.workspace_id) && !(await optedOut(scope, contact.id, 'email'))) {
        const token = await mint(db, scope, k, 'email');
        const vars = { first_name: String(contact.name || '').split(/\s+/)[0] || 'there', title: k.title, business: (await businessName(scope)) || 'Our team', link: linkUrl(token), expires: expiresText(k.expires_at) };
        await queueEmail(db, scope, contact.id, email, composeText(s, 'warn', vars));
      }
      await activity(db, scope, 'contract.expiry_warned', k.id, k.title);
      return 1;
    });
  }
  return warned;
}
