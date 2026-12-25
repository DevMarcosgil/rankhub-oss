// Harness Wave 8c — Seat profiles (HARNESS_SEATS, default off).
//
// A seat is a workspace member login (users + workspace_members). Waves 1–7
// gave the harness a shape per workspace and per key; a seat carried none —
// two people (or two AIs) in one business shared one wall. This module is the
// seat's own bench setup, inside the shop's rules:
//
//   - Profile store: one row per (workspace, user) in harness_seat_profiles
//     (migration 849): default project/role, the brief's scaffolding-profile
//     name + a short preference note, toolkit posture, SOP/Brain collection
//     visibility, an internal-only theme, and a tab landing arrangement.
//   - Narrow-only posture: the posture is an allowlist in the Wave 4 key
//     shape (`toolkit:<key>` / `tool:<toolkit>/<slug>`). At dispatch the
//     effective scope is key allowlist ∩ posture (src/api/tools.js), so a
//     posture can never widen what a key grants — that direction is
//     mathematically closed. The stored posture is fenced too: it may never
//     exceed the seat's CEILING (owner/admin-set, or derived from the
//     allowlists of the keys bound to the seat). A save that tries is
//     refused with `seat_widen_refused` and the refusal is written to the
//     Wave 2 work log — widening stays an owner act, never a quiet edit.
//   - Key binding: an API key binds to a seat through a `seat:<user_id>`
//     entry in its existing scopes JSON (the Wave 4 convention-entry
//     precedent — no migration for the binding). Dispatch resolves the seat
//     from the credential, never from the conversation (§3.6), and the
//     work-log actor stamps seat_user_id beside key_id.
//   - Visibility by absence: brain_collections / sop_collections list what
//     the seat may see; enforcement filters the lists (an out-of-scope item
//     is simply not there) and a direct fetch answers the same 404 as a
//     nonexistent item — absence, never an error that confirms existence.
//   - Theme is internal only (owner Decision 4): themeForSurface answers a
//     theme for internal shell surfaces and null for anything
//     customer-facing — the workspace brand (src/crm/doc-brand-core.js)
//     owns every customer surface and never reads a seat profile.
//
// With HARNESS_SEATS off the store refuses writes, reads answer empty, and
// nothing on the dispatch or brief path consults this module.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { keyAllowsTool, parseKeyScopes, updateKeyHarness, TOOLKIT_KEYS } from '../api/keys.js';
import { PROFILES } from './profile.js';
import { worklogEnabled, writeEntry as writeWorkLogEntry } from './worklog.js';

export const seatsEnabled = () => !!config.harness?.seats;

const NOTE_CAP = 500; // the owner-profile discipline (§3.2), at seat scale
const PRIVILEGED = ['owner', 'admin'];
const err = (code, message) => Object.assign(new Error(message), { code });

// A workspace member: the workspace_members row governs; the user's home
// workspace is the tolerant fallback (the ownedWorkspaces precedent).
export async function memberOf(workspaceId, userId) {
  if (!userId) return null;
  return one(`SELECT u.id, u.email, u.name, COALESCE(m.role, u.role) AS role
    FROM users u LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = ?
    WHERE u.id = ? AND (m.workspace_id IS NOT NULL OR u.workspace_id = ?)`,
    [Number(workspaceId), Number(userId), Number(workspaceId)]);
}

const parseJsonCol = (v) => {
  if (v == null) return null;
  try { const p = typeof v === 'string' ? JSON.parse(v) : v; return p ?? null; } catch { return null; }
};

const rowOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), user_id: Number(r.user_id),
  default_project_id: r.default_project_id == null ? null : Number(r.default_project_id),
  default_role_id: r.default_role_id || null,
  profile_name: r.profile_name || null,
  note: r.note || '',
  posture: parseJsonCol(r.posture_json),
  posture_ceiling: parseJsonCol(r.posture_ceiling_json),
  brain_collections: parseJsonCol(r.brain_collections_json),
  sop_collections: parseJsonCol(r.sop_collections_json),
  theme: parseJsonCol(r.theme_json),
  landing: parseJsonCol(r.landing_json),
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

export async function getSeatProfile(workspaceId, userId) {
  if (!seatsEnabled() || !userId) return null;
  const r = await one('SELECT * FROM harness_seat_profiles WHERE workspace_id = ? AND user_id = ?', [Number(workspaceId), Number(userId)]).catch(() => null);
  return rowOut(r);
}

// The dispatch question, in the Wave 4 shape: posture entries ARE key
// allowlist entries, so the same matcher answers. null posture = no
// narrowing; an empty array = an explicit posture that allows nothing.
export function postureAllowsTool(posture, toolKeyStr) {
  if (posture == null) return true;
  if (Array.isArray(posture) && posture.length === 0) return false;
  return keyAllowsTool(Array.isArray(posture) ? posture : [], toolKeyStr);
}

// Is one posture entry inside a ceiling? A toolkit entry needs the toolkit
// in the ceiling; a tool entry is inside when its toolkit or the exact tool
// is. Ceiling entries use the same shapes.
function entryWithinCeiling(entry, ceiling) {
  const toolM = /^tool:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(entry);
  if (toolM) return ceiling.includes(`toolkit:${toolM[1]}`) || ceiling.includes(entry);
  const tkM = /^toolkit:([a-z0-9-]+)$/.exec(entry);
  if (tkM) return ceiling.includes(entry);
  return false;
}

// The ceiling a seat's posture answers to: the stored ceiling when the owner
// set one; otherwise the union of the allowlists of the keys bound to the
// seat (a bound key with NO allowlist grants everything, so the ceiling is
// unrestricted — null); otherwise the posture already stored (a seat can
// only ever narrow from where it stands); otherwise nothing.
async function effectiveCeiling(workspaceId, targetUserId, existing) {
  if (existing?.posture_ceiling != null) return existing.posture_ceiling;
  const keys = await q('SELECT scopes FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL', [Number(workspaceId)]).catch(() => []);
  const bound = keys.filter((k) => parseKeyScopes(k.scopes).seat === Number(targetUserId));
  if (bound.length) {
    const union = new Set();
    for (const k of bound) {
      const p = parseKeyScopes(k.scopes);
      if (!p.toolkits && !p.tools.length) return null; // an unrestricted bound key = no ceiling
      for (const tk of p.toolkits || []) union.add(`toolkit:${tk}`);
      for (const t of p.tools) union.add(`tool:${t}`);
    }
    return [...union];
  }
  if (existing?.posture != null) return existing.posture;
  return [];
}

function validatePostureEntries(entries, field) {
  if (entries == null) return null;
  if (!Array.isArray(entries)) throw err('invalid_posture', `${field} must be an array of toolkit/tool entries.`);
  const out = [];
  for (const raw of entries) {
    const s = String(raw || '').trim();
    const tk = /^toolkit:([a-z0-9-]+)$/.exec(s);
    const tl = /^tool:([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(s);
    if (tk) {
      if (!TOOLKIT_KEYS.includes(tk[1])) throw err('invalid_posture', `Unknown toolkit "${tk[1]}" in ${field}.`);
      out.push(s);
    } else if (tl) {
      if (!TOOLKIT_KEYS.includes(tl[1])) throw err('invalid_posture', `Unknown toolkit "${tl[1]}" in ${field}.`);
      out.push(s);
    } else throw err('invalid_posture', `"${s}" is not a toolkit:<key> or tool:<toolkit>/<slug> entry.`);
  }
  return [...new Set(out)];
}

const validateCollections = (v, field) => {
  if (v == null) return null;
  if (!Array.isArray(v)) throw err('invalid_collections', `${field} must be an array of collection names.`);
  return [...new Set(v.map((s) => String(s || '').trim().slice(0, 40)).filter(Boolean))];
};

function validateTheme(v) {
  if (v == null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw err('invalid_theme', 'theme must be an object like { accent: "#1f3a5f", dark: false }.');
  const out = {};
  if (v.accent != null && v.accent !== '') {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(v.accent))) throw err('invalid_theme', 'theme.accent must be a #rrggbb color.');
    out.accent = String(v.accent).toLowerCase();
  }
  if (v.dark != null) out.dark = !!v.dark;
  return out;
}

// The widen refusal is evidence: it lands in the Wave 2 work log (when the
// log is live) under the seat that was targeted, whoever attempted the save.
async function logWidenRefusal(workspaceId, { actorUserId, targetUserId, attempted }) {
  if (!worklogEnabled()) return;
  try {
    await writeWorkLogEntry({
      workspaceId, projectId: null, tool: 'harness/seats',
      actor: { workspace_id: Number(workspaceId), user_id: actorUserId ?? null, seat_user_id: Number(targetUserId), kind: 'seat-profile' },
      request: { tool: 'harness/seats', args: { action: 'save', posture: attempted } },
      response: { state: 'refused', status: 422 },
      approver: { kind: 'auto', note: 'Wave 8c narrow-only rule: a posture may never exceed the seat ceiling' },
      resultState: { state: 'refused', status: 422, tool: 'harness/seats', code: 'seat_widen_refused' },
      state: 'refused',
      summary: `harness/seats — refused (seat ${targetUserId} posture widening past its ceiling)`,
      roleId: null, costUsd: 0,
      verified: { verified: [], not_checked: ['widen refusal recorded by the seat store; no profile write occurred'] },
      sessionLabel: null, constitutionVersion: null, profileName: null,
    });
  } catch { /* the log is evidence about the refusal, never a gate on it */ }
}

// Save a seat profile. actor = { user_id, kind } — the role is resolved from
// the workspace's own membership record, never trusted from the caller.
// Owner/admin may edit any seat and set the ceiling; a seat may edit only
// its own profile and never its ceiling. Any posture (whoever saves it)
// must fit the ceiling in force after the save.
export async function saveSeatProfile(workspaceId, targetUserId, patch = {}, actor = {}) {
  if (!seatsEnabled()) throw err('seats_disabled', 'Seat profiles are not enabled for this workspace (HARNESS_SEATS is off).');
  const ws = Number(workspaceId);
  const target = await memberOf(ws, targetUserId);
  if (!target) throw err('not_found', 'No such seat in this workspace.');
  const actorMember = await memberOf(ws, actor.user_id);
  if (!actorMember) throw err('seat_forbidden', 'The actor is not a seat in this workspace.');
  const privileged = PRIVILEGED.includes(actorMember.role);
  if (!privileged && Number(actor.user_id) !== Number(targetUserId)) {
    throw err('seat_forbidden', 'A seat may edit only its own profile; other seats are the owner’s to shape.');
  }
  if (patch.posture_ceiling !== undefined && !privileged) {
    throw err('seat_forbidden', 'Only the owner or an admin may set a seat’s ceiling — widening is an owner act.');
  }
  const existing = await getSeatProfile(ws, targetUserId);

  const next = {
    default_project_id: existing?.default_project_id ?? null,
    default_role_id: existing?.default_role_id ?? null,
    profile_name: existing?.profile_name ?? null,
    note: existing?.note ?? '',
    posture: existing?.posture ?? null,
    posture_ceiling: existing?.posture_ceiling ?? null,
    brain_collections: existing?.brain_collections ?? null,
    sop_collections: existing?.sop_collections ?? null,
    theme: existing?.theme ?? null,
    landing: existing?.landing ?? null,
  };
  if (patch.default_project_id !== undefined) {
    if (patch.default_project_id == null) next.default_project_id = null;
    else {
      const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(patch.default_project_id), ws]);
      if (!p) throw err('not_found', 'That project is not in this workspace.');
      next.default_project_id = Number(patch.default_project_id);
    }
  }
  if (patch.default_role_id !== undefined) next.default_role_id = patch.default_role_id == null ? null : String(patch.default_role_id).slice(0, 80);
  if (patch.profile_name !== undefined) {
    if (patch.profile_name == null || patch.profile_name === '') next.profile_name = null;
    else if (!PROFILES[String(patch.profile_name)]) throw err('invalid_profile', `Unknown scaffolding profile "${patch.profile_name}".`);
    else next.profile_name = String(patch.profile_name);
  }
  if (patch.note !== undefined) next.note = String(patch.note || '').slice(0, NOTE_CAP);
  if (patch.posture_ceiling !== undefined) next.posture_ceiling = validatePostureEntries(patch.posture_ceiling, 'posture_ceiling');
  if (patch.posture !== undefined) next.posture = validatePostureEntries(patch.posture, 'posture');
  if (patch.brain_collections !== undefined) next.brain_collections = validateCollections(patch.brain_collections, 'brain_collections');
  if (patch.sop_collections !== undefined) next.sop_collections = validateCollections(patch.sop_collections, 'sop_collections');
  if (patch.theme !== undefined) next.theme = validateTheme(patch.theme);
  if (patch.landing !== undefined) next.landing = patch.landing == null ? null : (typeof patch.landing === 'object' && !Array.isArray(patch.landing) ? patch.landing : (() => { throw err('invalid_landing', 'landing must be an object like { lead: "sops" }.'); })());

  // Narrow-only, enforced on the store: the posture in force after this save
  // must fit the ceiling in force after this save (a patch that raises the
  // ceiling and widens the posture in one owner act is fine — the ceiling
  // in the same patch governs).
  if (next.posture != null) {
    const ceiling = next.posture_ceiling != null ? next.posture_ceiling : await effectiveCeiling(ws, targetUserId, existing);
    if (ceiling != null) {
      const beyond = next.posture.filter((e) => !entryWithinCeiling(e, ceiling));
      if (beyond.length) {
        await logWidenRefusal(ws, { actorUserId: Number(actor.user_id), targetUserId, attempted: next.posture });
        throw err('seat_widen_refused', `Posture entries beyond this seat’s ceiling: ${beyond.join(', ')}. A seat profile can only narrow; widening is an owner act (raise the ceiling first).`);
      }
    }
  }

  const j = (v) => (v == null ? null : JSON.stringify(v));
  await q(`INSERT INTO harness_seat_profiles (workspace_id, user_id, default_project_id, default_role_id, profile_name, note, posture_json, posture_ceiling_json, brain_collections_json, sop_collections_json, theme_json, landing_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE default_project_id = VALUES(default_project_id), default_role_id = VALUES(default_role_id),
      profile_name = VALUES(profile_name), note = VALUES(note), posture_json = VALUES(posture_json),
      posture_ceiling_json = VALUES(posture_ceiling_json), brain_collections_json = VALUES(brain_collections_json),
      sop_collections_json = VALUES(sop_collections_json), theme_json = VALUES(theme_json), landing_json = VALUES(landing_json)`,
    [ws, Number(targetUserId), next.default_project_id, next.default_role_id, next.profile_name, next.note,
     j(next.posture), j(next.posture_ceiling), j(next.brain_collections), j(next.sop_collections), j(next.theme), j(next.landing)]);
  return getSeatProfile(ws, targetUserId);
}

// Every seat in the workspace with its profile (or null) and the keys bound
// to it. The tab's Seats section and the seats tool read this one shape.
export async function listSeats(workspaceId) {
  if (!seatsEnabled()) return [];
  const ws = Number(workspaceId);
  const members = await q(`SELECT u.id AS user_id, u.email, u.name, COALESCE(m.role, u.role) AS role
    FROM users u LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = ?
    WHERE m.workspace_id IS NOT NULL OR u.workspace_id = ?
    GROUP BY u.id, u.email, u.name, role ORDER BY u.id`, [ws, ws]);
  const profiles = await q('SELECT * FROM harness_seat_profiles WHERE workspace_id = ?', [ws]).catch(() => []);
  const byUser = new Map(profiles.map((r) => [Number(r.user_id), rowOut(r)]));
  const keys = await q('SELECT id, name, prefix, scopes, revoked_at FROM api_keys WHERE workspace_id = ? ORDER BY id DESC', [ws]).catch(() => []);
  const bound = new Map();
  for (const k of keys) {
    const seat = parseKeyScopes(k.scopes).seat;
    if (seat != null) {
      if (!bound.has(seat)) bound.set(seat, []);
      bound.get(seat).push({ id: Number(k.id), name: k.name, prefix: k.prefix, revoked: !!k.revoked_at });
    }
  }
  return members.map((m) => ({
    user_id: Number(m.user_id), email: m.email, name: m.name, role: m.role,
    profile: byUser.get(Number(m.user_id)) || null,
    bound_keys: bound.get(Number(m.user_id)) || [],
  }));
}

// Bind (or unbind, seatUserId null) a key to a seat. Owner/admin only; the
// binding rides the key's scopes JSON through the one key store.
export async function bindKeyToSeat(workspaceId, keyId, seatUserId, actor = {}) {
  if (!seatsEnabled()) throw err('seats_disabled', 'Seat profiles are not enabled for this workspace (HARNESS_SEATS is off).');
  const ws = Number(workspaceId);
  const actorMember = await memberOf(ws, actor.user_id);
  if (!actorMember || !PRIVILEGED.includes(actorMember.role)) throw err('seat_forbidden', 'Binding a key to a seat is an owner/admin act.');
  if (seatUserId != null && !(await memberOf(ws, seatUserId))) throw err('not_found', 'No such seat in this workspace.');
  const updated = await updateKeyHarness(ws, keyId, { seat: seatUserId == null ? null : Number(seatUserId) });
  if (!updated) throw err('not_found', 'No such key in this workspace.');
  return { key_id: Number(keyId), seat_user_id: seatUserId == null ? null : Number(seatUserId) };
}

// Who is this credential's seat? Identity comes from the credential, never
// the conversation: an API key's `seat:` entry binds it; a session caller is
// their own seat. Returns { user_id, profile|null, bound } or null when the
// caller carries no seat at all (an unbound key with no profile behind it).
export async function seatForAuth(workspaceId, auth = {}) {
  if (!seatsEnabled()) return null;
  const ws = Number(workspaceId);
  if (auth.kind === 'api-key' && auth.apiKey) {
    const seatId = parseKeyScopes(auth.apiKey.scopes).seat;
    if (seatId == null) return null;
    return { user_id: seatId, profile: await getSeatProfile(ws, seatId), bound: true };
  }
  const uid = auth.user?.id ?? auth.user_id ?? null;
  if (!uid) return null;
  const profile = await getSeatProfile(ws, uid);
  return profile ? { user_id: Number(uid), profile, bound: false } : null;
}

// The collections of one kind ('brain' | 'sop') a seat may see: null = all.
export function visibleCollections(profile, kind) {
  if (!profile) return null;
  return kind === 'sop' ? (profile.sop_collections ?? null) : (profile.brain_collections ?? null);
}

// Owner Decision 4, as a function: a seat theme exists for internal shell
// surfaces only. Customer-facing renders never consult a seat profile — the
// workspace brand owns them — so this answers null for 'customer', always.
export function themeForSurface(profile, surface) {
  if (surface !== 'internal') return null;
  return profile?.theme ?? null;
}
