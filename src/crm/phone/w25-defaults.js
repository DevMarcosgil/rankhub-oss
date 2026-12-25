// Channel settings and default phone preferences (W2.5: D-A1-112 defaults for new sub-accounts, D-A1-103/109 switches).
// Imports no phone store, so crm/phone/store.js can call applyNewNumberDefaults without an import loop.
import { q, one } from '../../db.js';
import { fail, activity } from '../store.js';
import { cleanPhonePrefs, applyDefaults, PREF_KEYS } from './w25-rules.js';
import * as W92 from './w92.js';
import { config } from '../../config.js';

const flag = (v) => (['1', 'true', 'on', 1, true].includes(v) ? 1 : 0);

// ---------- first-send checks and lookups: the workspace's own switches (all start off) ----------
export const CHANNEL_DEFAULTS = { phone_check: 0, block_landline: 0, email_check: 0, inbound_lookup: 0, lookup_daily_cap: 200 };
export async function channelSettings(workspaceId) {
  const r = await one('SELECT phone_check, block_landline, email_check, inbound_lookup, lookup_daily_cap FROM crm_channel_settings WHERE workspace_id=?', [workspaceId]);
  return r ? { phone_check: Number(r.phone_check), block_landline: Number(r.block_landline), email_check: Number(r.email_check), inbound_lookup: Number(r.inbound_lookup), lookup_daily_cap: Number(r.lookup_daily_cap) } : { ...CHANNEL_DEFAULTS };
}
export async function saveChannelSettings(scope, input) {
  const cur = await channelSettings(scope.workspaceId);
  const next = { ...cur };
  for (const k of ['phone_check', 'block_landline', 'email_check', 'inbound_lookup']) if (input[k] !== undefined) next[k] = flag(input[k]);
  if (input.lookup_daily_cap !== undefined && input.lookup_daily_cap !== '') {
    const n = Number(input.lookup_daily_cap);
    if (!Number.isInteger(n) || n < 1 || n > 5000) fail(400, 'The daily lookup limit is 1 to 5000');
    next.lookup_daily_cap = n;
  }
  await q(`INSERT INTO crm_channel_settings (workspace_id, phone_check, block_landline, email_check, inbound_lookup, lookup_daily_cap, updated_by) VALUES (?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE phone_check=VALUES(phone_check), block_landline=VALUES(block_landline), email_check=VALUES(email_check), inbound_lookup=VALUES(inbound_lookup), lookup_daily_cap=VALUES(lookup_daily_cap), updated_by=VALUES(updated_by)`,
  [scope.workspaceId, next.phone_check, next.block_landline, next.email_check, next.inbound_lookup, next.lookup_daily_cap, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'channels.settings',NULL,?)", [scope.workspaceId, scope.projectId ?? null, scope.userId ?? null, JSON.stringify(next).slice(0, 300)]);
  return next;
}

// ---------- default phone preferences ----------
const parse = (t) => { try { const v = JSON.parse(t || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
// A workspace's own saved defaults, else (for a sub-account) its agency's. null when neither has any: nothing changes for the number.
export async function resolveDefaults(workspaceId, db = null) {
  const get = (sql, a) => (db ? db.get(sql, a) : one(sql, a));
  const own = await get('SELECT prefs FROM crm_phone_defaults WHERE workspace_id=?', [workspaceId]);
  if (own) return { source: 'own', prefs: parse(own.prefs) };
  const ws = await get('SELECT parent_workspace_id FROM workspaces WHERE id=?', [workspaceId]);
  if (ws?.parent_workspace_id) {
    const parent = await get('SELECT prefs FROM crm_phone_defaults WHERE workspace_id=?', [Number(ws.parent_workspace_id)]);
    if (parent) return { source: 'agency', prefs: parse(parent.prefs) };
  }
  return null;
}
export async function getDefaults(scope) {
  const r = await resolveDefaults(scope.workspaceId);
  return { source: r?.source || 'none', saved: r?.prefs || {}, effective: applyDefaults(r?.prefs || {}) };
}
export async function saveDefaults(scope, input) {
  const c = cleanPhonePrefs(input);
  if (c.error) fail(400, c.error);
  if (!Object.keys(c.value).length) fail(400, 'Choose at least one preference');
  await q('INSERT INTO crm_phone_defaults (workspace_id, prefs, updated_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE prefs=VALUES(prefs), updated_by=VALUES(updated_by)', [scope.workspaceId, JSON.stringify(c.value), scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'phone.defaults.saved',NULL,?)", [scope.workspaceId, scope.projectId ?? null, scope.userId ?? null, Object.keys(c.value).join(',')]);
  return { saved: c.value };
}
export async function clearDefaults(scope) {
  await q('DELETE FROM crm_phone_defaults WHERE workspace_id=?', [scope.workspaceId]);
  return { cleared: true };
}
// Inside the transaction that inserts a number: copy the defaults onto it. No saved defaults = no change at all.
export async function applyNewNumberDefaults(db, scope, numberId) {
  const r = await resolveDefaults(scope.workspaceId, db);
  if (!r) return false;
  const v = {};
  for (const k of PREF_KEYS) if (r.prefs[k] !== undefined) v[k] = r.prefs[k];
  const cols = Object.keys(v);
  if (!cols.length) return false;
  await db.run(`UPDATE crm_phone_numbers SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...cols.map((c) => v[c]), numberId, scope.workspaceId, scope.projectId]);
  await activity(db, scope, 'phone.defaults.applied', numberId, `${r.source}: ${cols.join(',')}`);
  return true;
}
// Push the saved defaults onto numbers already there (this workspace, every project). Overwrites what those numbers had, so it needs a confirm.
export async function applyToExisting(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm: this overwrites those preferences on every number in this workspace');
  const r = await resolveDefaults(scope.workspaceId);
  if (!r) fail(409, 'Save the defaults first');
  const cols = PREF_KEYS.filter((k) => r.prefs[k] !== undefined);
  if (!cols.length) fail(409, 'Save the defaults first');
  // W9.2 D-A2-019: pushing a route to every number changes where their calls go, so it needs the same second factor (flag CRM_PHONE_ROUTE_2FA).
  if (cols.includes('route') && config.crm?.phoneRouteTwoFactor) await W92.requireSecondFactor(scope, input.second_factor);
  const res = await q(`UPDATE crm_phone_numbers SET ${cols.map((c) => `${c}=?`).join(', ')}, updated_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND status<>'released'`, [...cols.map((c) => r.prefs[c]), scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'phone.defaults.pushed',NULL,?)", [scope.workspaceId, scope.projectId ?? null, scope.userId ?? null, `${res.affectedRows} numbers`]);
  return { updated: Number(res.affectedRows) };
}
