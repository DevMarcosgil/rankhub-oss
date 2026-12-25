// src/concierge/referrals.js — Concierge TrnKey parity (2026-12-14): the cross-workspace referral record.
// Parity basis: docs/program/parity-trnkey-2026-10-07.md rows "Client registration" (the referral record),
// "Pipeline tracking + live status updates" (the partner status page), "Co-branded client experience"
// (cobrand_* carried on the record) and "Who referred you" (referrer_name / referrer_email / referrer_company),
// plus docs/teardown/trnkey-features.csv. Salvaged from Wave 614 §3 with its known defects fixed, not ported:
//   - the token hint is the LAST 6 characters (Mig-253 convention, CHAR(6)), not slice(-8);
//   - scrubAccessCodes also catches a bare standalone code ("4411", "Gate code is 4411") and no longer
//     eats ordinary text (years, prices, phone numbers, bed/bath counts pass through untouched);
//   - the migration carries no CHARSET/COLLATE clause (repo law since migration 142).
// One store, two surfaces: Classic tool pages (src/tools/concierge-referrals.js) and the ROS native pages
// (src/ros/concierge-referral-routes.js) both call only this file, and the public /concierge intake and the
// partner status page (src/routes/concierge.js) call it too. Nothing here sends email or SMS, ever.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, str } from '../crm/store.js';
import { fmtDate } from '../field/store.js';

export const CLIENT_ROLES = ['buyer', 'seller', 'renter', 'resident', 'investor', 'commercial'];
export const CLIENT_ROLE_LABELS = { buyer: 'Buyer', seller: 'Seller', renter: 'Renter', resident: 'Resident', investor: 'Investor', commercial: 'Commercial' };
export const JOURNEY_STATUSES = ['submitted', 'assigned', 'scheduled', 'in_progress', 'completed', 'canceled'];
export const JOURNEY_LABELS = { submitted: 'Submitted', assigned: 'Assigned', scheduled: 'Scheduled', in_progress: 'In progress', completed: 'Completed', canceled: 'Canceled' };
export const TERMINAL_STATUSES = ['completed', 'canceled'];
export const DATE_FIELDS = ['inspection_date', 'under_contract_date', 'closing_date', 'possession_date'];
export const DATE_LABELS = { inspection_date: 'Inspection', under_contract_date: 'Under contract', closing_date: 'Closing', possession_date: 'Possession' };
const TOKEN_TTL_DAYS = 90;

// ---------- access-code scrubber ----------
// A shared snapshot never carries a door, gate, lockbox, keypad, alarm or garage code. Two shapes are caught:
//   labelled  "Gate code is 4411", "lockbox: 88-12", "alarm pin #4411"  -> the value becomes the marker
//   bare      a whole note or a whole sentence that is nothing but the code ("4411", "*4411#")
// Ordinary text is left alone on purpose: a bare-code rule that fired mid-sentence would eat years, prices,
// ZIPs and phone numbers, so a code standing inside a sentence is only scrubbed when it is labelled.
const REDACTED = '[access code removed]';
// The value must contain a digit, so ordinary labelled words survive: "the door is red" and "the code is on
// the fridge" are not codes and pass through untouched.
const LABELLED_CODE = /\b(?:(?:gate|door|lockbox|keypad|alarm|garage|entry|access|security)\s*(?:code|pin|passcode)?|code|pin|passcode)\s*(?:is|=|:|#)?\s*[#*]?(?=[A-Za-z0-9#*-]{3,12}(?![A-Za-z0-9#*-]))[A-Za-z0-9#*-]*\d[A-Za-z0-9#*-]*/gi;
const BARE_SEGMENT = /^[\s#*]*\d[\d#*-]{2,10}[\s#*]*$/;

export function scrubAccessCodes(text) {
  const labelled = String(text || '').replace(LABELLED_CODE, REDACTED);
  return labelled
    .split(/(?<=[.;\n])/)
    .map((segment) => {
      if (!BARE_SEGMENT.test(segment.trim()) || !/\d{4,}/.test(segment)) return segment;
      return `${segment.match(/^\s*/)[0]}${REDACTED}`;
    })
    .join('')
    .trim();
}

// ---------- partner token (Mig-253 family) ----------
export function hashConciergeToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}
// Mig-253 convention: the hint is the LAST 6 characters of the raw token.
export function tokenHint(raw) {
  return String(raw).slice(-6);
}
function mintToken(now = new Date()) {
  const raw = `rhconc_${crypto.randomBytes(24).toString('hex')}`;
  const expiresAt = new Date(now.getTime() + TOKEN_TTL_DAYS * 86400 * 1000);
  return { raw, hash: hashConciergeToken(raw), hint: tokenHint(raw), expiresAt };
}
// Fail-closed: a missing, wrong, expired or revoked token is a 404, indistinguishable from no such referral.
export function verifyPartnerToken(rawToken, row, now = new Date()) {
  if (!rawToken || !row?.partner_token_hash || row.partner_token_revoked_at) return { ok: false, status: 404 };
  if (!row.partner_token_expires_at || new Date(row.partner_token_expires_at).getTime() <= now.getTime()) return { ok: false, status: 404 };
  const a = Buffer.from(hashConciergeToken(rawToken), 'hex');
  const b = Buffer.from(String(row.partner_token_hash), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, status: 404 };
  return { ok: true, status: 200 };
}

// ---------- journey ----------
export function advanceJourneyStatus(currentStatus, nextStatus) {
  if (!JOURNEY_STATUSES.includes(nextStatus)) throw new Error(`invalid_journey_status: ${nextStatus}`);
  if (TERMINAL_STATUSES.includes(currentStatus)) throw new Error(`terminal_status: cannot transition from ${currentStatus}`);
  return nextStatus;
}

// ---------- payload construction (pure; the DB layer below is the only writer) ----------
const cleanDate = (v) => {
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};
const cleanEmail = (v) => {
  const s = String(v || '').trim();
  return s === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
};

export function buildReferralRow(input = {}, now = new Date()) {
  const role = String(input.client_role || 'buyer').trim().toLowerCase();
  if (!CLIENT_ROLES.includes(role)) throw new Error(`invalid_client_role: ${input.client_role}`);
  if (cleanEmail(input.client_email) === null) throw new Error('invalid_client_email');
  if (input.referrer_email != null && cleanEmail(input.referrer_email) === null) throw new Error('invalid_referrer_email');
  const token = mintToken(now);
  const text = (v, max) => String(v || '').trim().slice(0, max);
  const row = {
    workspace_id: Number(input.workspace_id),
    project_id: Number(input.project_id),
    source_workspace_id: input.source_workspace_id ? Number(input.source_workspace_id) : null,
    source_project_id: input.source_project_id ? Number(input.source_project_id) : null,
    target_workspace_id: input.target_workspace_id ? Number(input.target_workspace_id) : null,
    target_project_id: input.target_project_id ? Number(input.target_project_id) : null,
    client_role: role,
    client_name: text(input.client_name, 190),
    client_email: text(input.client_email, 190),
    client_phone: text(input.client_phone, 40),
    property_address: text(input.property_address, 300),
    property_city: text(input.property_city, 80),
    property_state: text(input.property_state, 2).toUpperCase(),
    property_zip: text(input.property_zip, 10),
    snapshot_notes: scrubAccessCodes(input.snapshot_notes || '') || null,
    referrer_name: text(input.referrer_name, 160) || null,
    referrer_email: text(input.referrer_email, 190) || null,
    referrer_company: text(input.referrer_company, 160) || null,
    cobrand_name: text(input.cobrand_name, 160),
    cobrand_logo: text(input.cobrand_logo, 500) || null,
    cobrand_color: /^#[0-9a-fA-F]{6}$/.test(String(input.cobrand_color || '')) ? String(input.cobrand_color) : '',
    journey_status: 'submitted',
    source_kind: input.source_kind === 'public' ? 'public' : 'staff',
    partner_token_hash: token.hash,
    partner_token_hint: token.hint,
    partner_token_expires_at: token.expiresAt,
    partner_token_revoked_at: null,
    created_by: input.created_by ? Number(input.created_by) : null,
  };
  for (const k of DATE_FIELDS) row[k] = cleanDate(input[k]);
  return { row, partner_raw_token: token.raw };
}

// The partner-readable shape: journey step, dates, role, place and the partner's own credit/co-branding.
// No client email or phone, no snapshot notes, no money (there is no money on this record at all).
export function partnerView(row) {
  if (!row) return null;
  const out = {
    id: Number(row.id),
    client_name: row.client_name || '',
    client_role: row.client_role,
    client_role_label: CLIENT_ROLE_LABELS[row.client_role] || row.client_role,
    property_city: row.property_city || '',
    property_state: row.property_state || '',
    journey_status: row.journey_status,
    journey_label: JOURNEY_LABELS[row.journey_status] || row.journey_status,
    referrer_name: row.referrer_name || '',
    referrer_company: row.referrer_company || '',
    partner_credit: row.referrer_company || row.cobrand_name || '',
    cobrand_name: row.cobrand_name || '',
    cobrand_logo: row.cobrand_logo || '',
    cobrand_color: row.cobrand_color || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  for (const k of DATE_FIELDS) out[k] = fmtDate(row[k]);
  return out;
}

export function referralRow(r) {
  if (!r) return null;
  const out = { ...r };
  delete out.partner_token_hash; // the hash never leaves the store; the raw token is shown once at mint
  for (const k of ['id', 'workspace_id', 'project_id']) out[k] = Number(r[k]);
  for (const k of ['source_workspace_id', 'source_project_id', 'target_workspace_id', 'target_project_id', 'created_by']) out[k] = r[k] == null ? null : Number(r[k]);
  for (const k of DATE_FIELDS) out[k] = fmtDate(r[k]);
  out.partner_token_expires_at = fmtDate(r.partner_token_expires_at);
  out.partner_token_revoked_at = fmtDate(r.partner_token_revoked_at);
  out.journey_label = JOURNEY_LABELS[r.journey_status] || r.journey_status;
  out.client_role_label = CLIENT_ROLE_LABELS[r.client_role] || r.client_role;
  return out;
}

// ---------- DB layer (every query scoped by workspace_id + project_id) ----------
const COLS = `id, workspace_id, project_id, source_workspace_id, source_project_id, target_workspace_id, target_project_id,
  client_role, client_name, client_email, client_phone, property_address, property_city, property_state, property_zip,
  snapshot_notes, inspection_date, under_contract_date, closing_date, possession_date,
  referrer_name, referrer_email, referrer_company, cobrand_name, cobrand_logo, cobrand_color,
  journey_status, source_kind, partner_token_hint, partner_token_expires_at, partner_token_revoked_at,
  created_by, created_at, updated_at`;

export async function createReferral(scope, input = {}) {
  let built;
  try {
    built = buildReferralRow({
      ...input,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      created_by: input.created_by ?? scope.userId ?? null,
    });
  } catch (e) { fail(400, e.message); }
  const { row, partner_raw_token } = built;
  const keys = Object.keys(row);
  const res = await q(
    `INSERT INTO concierge_referrals (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((k) => row[k]),
  );
  const saved = await readReferral(scope, res.insertId);
  return { referral: saved, partner_raw_token, partner_path: `/share/referral/${partner_raw_token}` };
}

export async function listReferrals(scope, { status = '' } = {}) {
  const where = ['workspace_id = ?', 'project_id = ?'];
  const args = [scope.workspaceId, scope.projectId];
  if (status) {
    if (!JOURNEY_STATUSES.includes(status)) fail(400, `status must be one of: ${JOURNEY_STATUSES.join(', ')}`);
    where.push('journey_status = ?'); args.push(status);
  }
  const rows = await q(`SELECT ${COLS} FROM concierge_referrals WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 200`, args);
  return rows.map(referralRow);
}

export async function readReferral(scope, id) {
  const row = await one(`SELECT ${COLS} FROM concierge_referrals WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Referral not found');
  return referralRow(row);
}

export async function advanceReferralStatus(scope, id, nextStatus) {
  const current = await readReferral(scope, id);
  let next;
  try { next = advanceJourneyStatus(current.journey_status, String(nextStatus || '')); }
  catch (e) { fail(400, e.message); }
  await q('UPDATE concierge_referrals SET journey_status = ?, updated_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [next, current.id, scope.workspaceId, scope.projectId]);
  return readReferral(scope, current.id);
}

export async function revokePartnerToken(scope, id) {
  const current = await readReferral(scope, id);
  await q('UPDATE concierge_referrals SET partner_token_revoked_at = NOW(3), updated_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [current.id, scope.workspaceId, scope.projectId]);
  return readReferral(scope, current.id);
}

// Rotating mints a fresh token and revokes the old one in the same write; the raw value is returned once.
export async function rotatePartnerToken(scope, id) {
  const current = await readReferral(scope, id);
  const token = mintToken();
  await q(`UPDATE concierge_referrals SET partner_token_hash = ?, partner_token_hint = ?, partner_token_expires_at = ?,
      partner_token_revoked_at = NULL, updated_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [token.hash, token.hint, token.expiresAt, current.id, scope.workspaceId, scope.projectId]);
  return { referral: await readReferral(scope, current.id), partner_raw_token: token.raw, partner_path: `/share/referral/${token.raw}` };
}

// The partner status lookup behind GET /share/referral/<token>: hash in, partner view out, 404 on anything off.
export async function partnerViewByToken(rawToken, now = new Date()) {
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length > 80) return null;
  const row = await one(`SELECT ${COLS}, partner_token_hash FROM concierge_referrals WHERE partner_token_hash = ?`, [hashConciergeToken(rawToken)]);
  if (!verifyPartnerToken(rawToken, row, now).ok) return null;
  return partnerView(row);
}

// Public /concierge intake: the receiving workspace + project come from the page link, and the caller
// (src/routes/concierge.js) has already confirmed the workspace carries the Concierge app.
export async function createPublicReferral({ workspaceId, projectId }, input = {}) {
  const name = str(input.client_name, { max: 190, label: 'Your name' });
  if (!name) fail(400, 'Your name is required');
  return createReferral({ workspaceId, projectId, userId: null }, { ...input, source_kind: 'public' });
}
