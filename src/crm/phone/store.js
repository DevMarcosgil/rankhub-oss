import { workspaceHold } from '../../launch/workspace-delivery.js';
// Phone System records (lane 16): switches, numbers, pools, IVR menus, carrier registration status, call scripts and the
// power-dialer queue. Every function takes a scope { workspaceId, projectId, userId } from the session.
// Nothing here calls a carrier except searchAvailable / buyNumber / refreshRegistrations, and those need CRM_TWILIO_ENABLED=1
// plus a Twilio connection on the project (provider.js returns null otherwise).
import crypto from 'node:crypto';
import { q, one } from '../../db.js';
import { config } from '../../config.js';
import { tx, fail, str, idOf, activity } from '../store.js';
import { providerFor, hasCredentials } from './provider.js';
import { normalizeTree, IvrError, summarize } from './ivr.js';
import * as R from './rules.js';
import { applyNewNumberDefaults } from './w25-defaults.js'; // W2.5 D-A1-112
import * as W92 from './w92.js'; // W9.2: countries, second factor, pool log, keyword, GBP source
import * as VK from './visit-keyword.js'; // lane C GHL-751 (CRM_CALL_VISIT_KEYWORD)
import * as REC from './recordings.js'; // lane C GHL-046 (CRM_CALL_RECORDING_PLAYER)
import * as FN from './from-number.js'; // lane C D-A2-015 / GHL-753 (CRM_SMS_FROM_NUMBER, CRM_RING_USER_PHONE)

const flag = (v) => (['1', 'true', 'on', 1, true].includes(v) ? 1 : 0);
export const ROUTES = ['forward', 'ring_user', 'ivr', 'voicemail', 'voice_ai'];
export const SOURCES = ['purchased', 'ported', 'verified', 'manual'];
export const DEFAULT_RECORDING_NOTICE = 'This call may be recorded for quality and training purposes.';
export const DEFAULT_TEXTBACK = 'Sorry we missed your call. How can we help? Reply here and we will get back to you.';
const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };

export const webhookUrl = (number, kind) => `${config.appUrl}/hooks/phone/${number.token}/${kind}`;
const newToken = () => crypto.randomBytes(16).toString('hex');

// ---------- switches ----------
export async function switches(workspaceId) {
  const row = await one('SELECT * FROM crm_phone_switches WHERE workspace_id=?', [workspaceId]);
  return { sms_live: Number(row?.sms_live || 0), voice_live: Number(row?.voice_live || 0), whatsapp_live: Number(row?.whatsapp_live || 0), sms_daily_cap: Number(row?.sms_daily_cap || 200) };
}
// Owner/admin only (the caller checks the role). Turning one on is written to CRM activity.
export async function saveSwitches(scope, input) {
  const before = await switches(scope.workspaceId);
  const cap = Number(input.sms_daily_cap ?? before.sms_daily_cap);
  if (!Number.isInteger(cap) || cap < 1 || cap > 5000) fail(400, 'Daily text limit must be 1-5000');
  const v = {
    sms_live: input.sms_live === undefined ? before.sms_live : flag(input.sms_live),
    voice_live: input.voice_live === undefined ? before.voice_live : flag(input.voice_live),
    whatsapp_live: input.whatsapp_live === undefined ? before.whatsapp_live : flag(input.whatsapp_live),
  };
  await q(`INSERT INTO crm_phone_switches (workspace_id, sms_live, voice_live, whatsapp_live, sms_daily_cap, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE sms_live=VALUES(sms_live), voice_live=VALUES(voice_live), whatsapp_live=VALUES(whatsapp_live), sms_daily_cap=VALUES(sms_daily_cap), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, v.sms_live, v.voice_live, v.whatsapp_live, cap, scope.userId ?? null]);
  for (const k of ['sms_live', 'voice_live', 'whatsapp_live']) {
    if (v[k] !== before[k] && scope.projectId) await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'phone.switch',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, `${k} turned ${v[k] ? 'ON' : 'off'}`]);
  }
  return { saved: true, ...v, sms_daily_cap: cap };
}

// What the Phone page shows: why each channel is on or off. Nothing secret.
export async function status(scope) {
  const sw = await switches(scope.workspaceId);
  const creds = await hasCredentials(scope.workspaceId, scope.projectId);
  const numbers = Number((await one("SELECT COUNT(*) AS n FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active'", [scope.workspaceId, scope.projectId])).n);
  const base = { twilioEnabled: !!config.crm?.twilioEnabled, sendEnabled: !!config.crm?.sendEnabled, switches: sw, hasCreds: creds, hasNumber: numbers > 0 };
  const channels = Object.fromEntries(await Promise.all(['sms', 'whatsapp', 'call'].map(async c => {
    const reason = await workspaceHold(scope.workspaceId, 'crm_outbound_' + (c === 'call' ? 'calls' : c));
    return [c, reason ? { on: false, reason } : R.gate(c, base)];
  })));
  return {
    provider: 'twilio', operator_enabled: base.twilioEnabled, send_enabled: base.sendEnabled, connected: creds, numbers, switches: sw,
    channels,
    key_status: 'built-needs-key',
  };
}

// ---------- numbers ----------
const numberRow = async (db, scope, id) => {
  const n = await db.get('SELECT * FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Number'), scope.workspaceId, scope.projectId]);
  if (!n) fail(404, 'Number not found');
  return n;
};
export const getNumber = (scope, id) => numberRow({ get: one }, scope, id);
export async function listNumbers(scope) {
  const rows = await q(`SELECT n.*, p.name AS pool_name, m.name AS ivr_name,
      (SELECT COUNT(*) FROM crm_call_sessions s WHERE s.workspace_id=n.workspace_id AND s.project_id=n.project_id AND s.number_id=n.id) AS calls
    FROM crm_phone_numbers n LEFT JOIN crm_number_pools p ON p.id=n.pool_id AND p.workspace_id=n.workspace_id
    LEFT JOIN crm_ivr_menus m ON m.id=n.ivr_id AND m.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.project_id=? AND n.status<>'released' ORDER BY n.id`, [scope.workspaceId, scope.projectId]);
  const perUser = FN.fromNumberOn() || FN.boxesOn();
  return rows.map((n) => { if (!perUser) delete n.assigned_user_id; return n; }).map((n) => ({ ...n, display: R.pretty(n.e164), calls: Number(n.calls), loop_warning: R.loopWarning(R.forwardLoop(n, rows)), urls: { sms: webhookUrl(n, 'sms'), voice: webhookUrl(n, 'voice'), status: webhookUrl(n, 'status') } }));
}
export async function activeNumbers(scope) { return q("SELECT * FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active' ORDER BY id", [scope.workspaceId, scope.projectId]); }

// An existing number (already bought, ported, or a verified caller ID). The owner points the carrier's webhooks at urls.*.
export async function addNumber(scope, input) {
  const e164 = R.toE164(input.e164 || input.number);
  if (!e164) fail(400, 'Enter the number with area code, such as (502) 555-0123');
  const source = SOURCES.includes(input.source) ? input.source : 'manual';
  const preset = W92.gbpPreset(input); // W9.2 GHL-752: a Google Business Profile number (flag CRM_GBP_CALL_TRACKING)
  const label = str(preset ? preset.label : input.label, { max: 80, label: 'Label' });
  const sid = str(input.provider_sid, { max: 64, label: 'Provider SID' });
  if (sid && !/^PN[0-9a-f]{32}$/i.test(sid)) fail(400, 'A Twilio number SID looks like PN followed by 32 letters and digits');
  return tx(async (db) => {
    if (await db.get('SELECT id FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [scope.workspaceId, scope.projectId, e164])) fail(409, 'That number is already on this project');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_phone_numbers WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 50) fail(409, 'Use up to 50 numbers per project');
    const r = await db.run('INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, tracking_source, provider_sid, token, kind, source, caller_id_verified) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, e164, label, preset ? preset.tracking_source : '', sid || null, newToken(), /^\+1(800|833|844|855|866|877|888)/.test(e164) ? 'toll_free' : 'local', source, source === 'verified' ? 1 : 0]);
    await activity(db, scope, 'phone.number.added', r.insertId, `${e164} (${source})`);
    await applyNewNumberDefaults(db, scope, r.insertId); // W2.5: the workspace's (or its agency's) default phone preferences
    return { id: r.insertId };
  });
}

export async function searchAvailable(scope, input) {
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off or this project has no Twilio connection');
  try { return { numbers: await p.searchNumbers({ country: input.country || 'US', type: input.type === 'toll_free' ? 'toll_free' : 'local', areaCode: input.area_code, contains: input.contains, limit: 10 }) }; }
  catch (e) { fail(502, `Number search failed: ${e.message}`); }
}
// Buying a number costs money at the carrier: it needs confirm=1 and is never run by a workflow.
export async function buyNumber(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the purchase: the carrier bills for the number');
  const e164 = R.toE164(input.e164);
  if (!e164) fail(400, 'Choose a number from the search results');
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off or this project has no Twilio connection');
  const token = newToken();
  const urls = { smsUrl: webhookUrl({ token }, 'sms'), voiceUrl: webhookUrl({ token }, 'voice'), statusUrl: webhookUrl({ token }, 'status') };
  let bought;
  try { bought = await p.buyNumber({ e164, ...urls, label: str(input.label, { max: 60, label: 'Label' }) || undefined }); }
  catch (e) { fail(502, `The carrier refused the purchase: ${e.message}`); }
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, provider_sid, token, kind, source) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, bought.e164 || e164, str(input.label, { max: 80, label: 'Label' }), bought.sid, token, /^\+1(800|833|844|855|866|877|888)/.test(e164) ? 'toll_free' : 'local', 'purchased']);
    await activity(db, scope, 'phone.number.bought', r.insertId, bought.e164 || e164);
    await applyNewNumberDefaults(db, scope, r.insertId);
    return { id: r.insertId, e164: bought.e164 || e164 };
  });
}

export async function updateNumber(scope, input) {
  return tx(async (db) => {
    const n = await db.get('SELECT * FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.number_id, 'Number'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Number not found');
    const v = {};
    if (input.label !== undefined) v.label = str(input.label, { max: 80, label: 'Label' });
    if (input.route !== undefined) { if (!ROUTES.includes(input.route)) fail(400, `Route is one of ${ROUTES.join(', ')}`); v.route = input.route; }
    if (input.forward_to !== undefined) { const t = input.forward_to === '' ? '' : R.toE164(input.forward_to); if (input.forward_to !== '' && !t) fail(400, 'Forward to needs a full number'); v.forward_to = t; }
    if (input.forward_ring_seconds !== undefined) { const s = Number(input.forward_ring_seconds); if (!Number.isInteger(s) || s < 5 || s > 60) fail(400, 'Ring time is 5 to 60 seconds'); v.forward_ring_seconds = s; }
    if (input.whisper !== undefined) v.whisper = str(input.whisper, { max: 200, label: 'Whisper message' });
    if (input.keyword !== undefined) v.keyword = W92.keywordFor(input, n.keyword || ''); // W9.2 GHL-751 (flag CRM_CALL_REPORT_V2)
    if (input.record_calls !== undefined) v.record_calls = flag(input.record_calls);
    if (input.recording_notice !== undefined) v.recording_notice = str(input.recording_notice, { max: 300, label: 'Recording notice' });
    if (input.voicemail_enabled !== undefined) v.voicemail_enabled = flag(input.voicemail_enabled);
    if (input.voicemail_greeting !== undefined) v.voicemail_greeting = str(input.voicemail_greeting, { max: 500, label: 'Voicemail greeting' });
    if (input.missed_call_textback !== undefined) v.missed_call_textback = flag(input.missed_call_textback);
    if (input.textback_body !== undefined) v.textback_body = str(input.textback_body, { max: 320, label: 'Text-back message' });
    if (input.tracking_source !== undefined) v.tracking_source = str(input.tracking_source, { max: 40, label: 'Tracking source' }).toLowerCase();
    if (input.capabilities !== undefined) { const caps = [...new Set(String(input.capabilities).split(',').map((c) => c.trim()).filter(Boolean))]; if (!caps.length || caps.some((c) => !['sms', 'mms', 'voice', 'whatsapp'].includes(c))) fail(400, 'Capabilities are sms, mms, voice, whatsapp'); v.capabilities = caps.join(','); }
    if (input.cnam !== undefined) { try { v.cnam = R.cleanCnam(input.cnam); } catch (e) { fail(400, e.message); } }
    if (input.ivr_id !== undefined) {
      if (input.ivr_id === '' || input.ivr_id === null) v.ivr_id = null;
      else {
        const m = await db.get('SELECT id FROM crm_ivr_menus WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [idOf(input.ivr_id, 'Menu'), scope.workspaceId, scope.projectId]);
        if (!m) fail(404, 'Menu not found'); v.ivr_id = m.id;
      }
    }
    if (input.pool_id !== undefined) {
      if (input.pool_id === '' || input.pool_id === null) v.pool_id = null;
      else {
        const p = await db.get('SELECT id FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.pool_id, 'Pool'), scope.workspaceId, scope.projectId]);
        if (!p) fail(404, 'Pool not found'); v.pool_id = p.id;
      }
    }
    // Lane C: the user a number belongs to (D-A2-015 / GHL-758) and forwarding to a chosen user's profile phone (GHL-753). Each refuses
    // a change while its flag is off; a form without the field changes nothing. With the flags off the fields are ignored, as on main.
    if (input.assigned_user_id !== undefined && (FN.fromNumberOn() || FN.boxesOn())) { const a = await FN.assignedFor(db, scope, input.assigned_user_id, n.assigned_user_id ?? null); if (a !== (n.assigned_user_id ?? null)) v.assigned_user_id = a; }
    if (FN.ringUserOn() && input.ring_user_id !== undefined && String(input.ring_user_id) !== '') v.forward_to = await FN.ringTarget(db, scope, input.ring_user_id);
    const next = { ...n, ...v };
    if (next.route === 'ivr' && !next.ivr_id) fail(400, 'Choose a menu for the IVR route');
    if (input.route !== undefined && ['forward', 'ring_user'].includes(next.route) && !next.forward_to) fail(400, 'Set the number to forward calls to');
    if (next.record_calls && !next.recording_notice) v.recording_notice = DEFAULT_RECORDING_NOTICE; // a recorded call always carries a notice
    if (next.missed_call_textback && !next.textback_body) v.textback_body = DEFAULT_TEXTBACK;
    const cols = Object.keys(v);
    if (!cols.length) fail(400, 'Nothing to change');
    // W9.2 D-A2-019: a changed route or forward-to number needs a second factor. Checked only now, after every field above has
    // validated, so a bad value returns 400 without using up a code.
    const routeChanged = (v.route !== undefined && v.route !== n.route) || (v.forward_to !== undefined && v.forward_to !== n.forward_to);
    if (routeChanged && config.crm?.phoneRouteTwoFactor) await W92.requireSecondFactor(scope, input.second_factor);
    await db.run(`UPDATE crm_phone_numbers SET ${cols.map((c) => `${c}=?`).join(', ')}, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?`, [...cols.map((c) => v[c]), n.id, scope.workspaceId]);
    await activity(db, scope, 'phone.number.updated', n.id, cols.join(', '));
    if (v.pool_id !== undefined && (v.pool_id ?? null) !== (n.pool_id ?? null)) await W92.logPoolChange(db, scope, n, n.pool_id, v.pool_id); // W9.2 D-A2-066
    // D-A2-065: a warning only, the save still goes through (the owner may be mid-change).
    const others = await db.all("SELECT id, e164, route, forward_to, status FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status<>'released'", [scope.workspaceId, scope.projectId]);
    return { id: Number(n.id), loop_warning: R.loopWarning(R.forwardLoop({ ...next, id: n.id }, others)) };
  });
}
export async function releaseNumber(scope, input) {
  const n = await getNumber(scope, input.number_id);
  if (!flag(input.confirm)) fail(400, 'Confirm releasing this number');
  if (n.provider_sid && n.source === 'purchased') {
    const p = await providerFor(scope.workspaceId, scope.projectId);
    if (!p) fail(409, 'Telephony is off or this project has no Twilio connection, so the number cannot be released at the carrier');
    try { await p.releaseNumber(n.provider_sid); } catch (e) { fail(502, `The carrier refused: ${e.message}`); }
  }
  if (n.pool_id) await W92.logPoolChange({ get: one, run: q }, scope, n, n.pool_id, null); // W9.2 D-A2-066 (flag CRM_PHONE_POOL_LOG)
  await q("UPDATE crm_phone_numbers SET status='released', pool_id=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [n.id, scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'phone.number.released',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, n.id, n.e164]);
  return { id: Number(n.id), released: true };
}

// ---------- pools (dynamic number insertion) ----------
export async function listPools(scope) {
  return q(`SELECT p.*, (SELECT COUNT(*) FROM crm_phone_numbers n WHERE n.workspace_id=p.workspace_id AND n.project_id=p.project_id AND n.pool_id=p.id AND n.status='active') AS numbers
    FROM crm_number_pools p WHERE p.workspace_id=? AND p.project_id=? ORDER BY p.name`, [scope.workspaceId, scope.projectId]);
}
export async function createPool(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Pool name' });
  const src = str(input.tracking_source, { max: 40, label: 'Tracking source' }).toLowerCase();
  return tx(async (db) => {
    if (await db.get('SELECT id FROM crm_number_pools WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A pool with that name exists');
    const r = await db.run('INSERT INTO crm_number_pools (workspace_id, project_id, name, tracking_source) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, src]);
    return { id: r.insertId };
  });
}
// The number a visitor sees on the site. The same visitor key always gets the same number of the pool.
export async function numberForVisitor(scope, input) {
  const p = await one('SELECT * FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.pool_id, 'Pool'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Pool not found');
  const key = str(input.visitor_key, { max: 120, min: 1, label: 'Visitor key' });
  const nums = await q("SELECT id, e164, status FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND pool_id=? AND status='active'", [scope.workspaceId, scope.projectId, p.id]);
  const pick = R.poolPick(nums, key);
  if (!pick) fail(409, 'This pool has no active numbers');
  return { e164: pick.e164, display: R.pretty(pick.e164), tracking_source: p.tracking_source };
}

// ---------- IVR menus ----------
export async function listIvr(scope) {
  const rows = await q('SELECT id, name, tree, active, version, updated_at FROM crm_ivr_menus WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => { let tree = null; try { tree = JSON.parse(r.tree); } catch { tree = null; } return { ...r, tree, summary: tree ? summarize(tree) : null }; });
}
export async function saveIvr(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Menu name' });
  let tree;
  try { tree = normalizeTree(input.tree); } catch (e) { if (e instanceof IvrError) fail(400, e.message); throw e; }
  const json = JSON.stringify(tree);
  return tx(async (db) => {
    if (input.ivr_id) {
      const m = await db.get('SELECT * FROM crm_ivr_menus WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.ivr_id, 'Menu'), scope.workspaceId, scope.projectId]);
      if (!m) fail(404, 'Menu not found');
      if (m.name !== name && await db.get('SELECT id FROM crm_ivr_menus WHERE workspace_id=? AND project_id=? AND name=? AND id<>?', [scope.workspaceId, scope.projectId, name, m.id])) fail(409, 'A menu with that name exists');
      await db.run('UPDATE crm_ivr_menus SET name=?, tree=?, version=version+1, updated_by=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [name, json, scope.userId ?? null, m.id, scope.workspaceId]);
      await activity(db, scope, 'phone.ivr.updated', m.id, name);
      return { id: Number(m.id), version: m.version + 1 };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_ivr_menus WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 20) fail(409, 'Use up to 20 menus per project');
    if (await db.get('SELECT id FROM crm_ivr_menus WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A menu with that name exists');
    const r = await db.run('INSERT INTO crm_ivr_menus (workspace_id, project_id, name, tree, updated_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, json, scope.userId ?? null]);
    await activity(db, scope, 'phone.ivr.created', r.insertId, name);
    return { id: r.insertId, version: 1 };
  });
}
export async function deleteIvr(scope, input) {
  const id = idOf(input.ivr_id, 'Menu');
  const used = await one("SELECT COUNT(*) AS n FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND ivr_id=? AND status<>'released'", [scope.workspaceId, scope.projectId, id]);
  if (Number(used.n)) fail(409, 'A number still routes to this menu. Change its route first.');
  const r = await q('DELETE FROM crm_ivr_menus WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Menu not found');
  return { deleted: true };
}

// ---------- registrations ----------
export async function listRegistrations(scope) {
  const rows = await q('SELECT * FROM crm_phone_registrations WHERE workspace_id=? AND project_id=? ORDER BY kind, ref', [scope.workspaceId, scope.projectId]);
  const by = new Map(rows.map((r) => [`${r.kind}:${r.ref}`, r]));
  const out = Object.entries(R.REG_KINDS).filter(([k]) => !R.PER_NUMBER_KINDS.has(k)).map(([kind, label]) => {
    const r = by.get(`${kind}:`);
    return { kind, label, ref: '', status: r?.status || 'not_started', provider_sid: r?.provider_sid || '', details: parseJson(r?.details), throughput_note: r?.throughput_note || '', last_error: r?.last_error || '', last_checked_at: r?.last_checked_at || null };
  });
  for (const r of rows.filter((x) => R.PER_NUMBER_KINDS.has(x.kind))) out.push({ kind: r.kind, label: R.REG_KINDS[r.kind], ref: r.ref, status: r.status, provider_sid: r.provider_sid || '', details: parseJson(r.details), throughput_note: r.throughput_note, last_error: r.last_error, last_checked_at: r.last_checked_at });
  return out;
}
const parseJson = (t) => { try { const v = JSON.parse(t || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
// A status typed in by an owner for a step that happens outside RankHub (or recorded from the carrier's page). The words are
// the carrier's; details are small text fields. RankHub never marks something approved on its own.
export async function saveRegistration(scope, input) {
  const kind = Object.keys(R.REG_KINDS).includes(input.kind) ? input.kind : fail(400, 'Unknown registration type');
  let ref = '';
  if (R.PER_NUMBER_KINDS.has(kind)) { ref = String((await getNumber(scope, input.number_id)).id); }
  const status = R.REG_STATUSES.includes(input.status) ? input.status : fail(400, `Status is one of ${R.REG_STATUSES.join(', ')}`);
  const details = {};
  for (const k of ['legal_name', 'use_case', 'sample_message', 'bundle_sid', 'port_carrier', 'port_date', 'note']) if (input[k] !== undefined && input[k] !== '') details[k] = str(input[k], { max: k === 'sample_message' ? 320 : 120, label: k });
  const sid = str(input.provider_sid, { max: 64, label: 'Provider SID' });
  const throughput = str(input.throughput_note, { max: 200, label: 'Throughput note' });
  await q(`INSERT INTO crm_phone_registrations (workspace_id, project_id, kind, ref, status, provider_sid, details, throughput_note, updated_by) VALUES (?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE status=VALUES(status), provider_sid=VALUES(provider_sid), details=VALUES(details), throughput_note=VALUES(throughput_note), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, kind, ref, status, sid || null, JSON.stringify(details), throughput, scope.userId ?? null]);
  if (kind === 'cnam' && ref) await q('UPDATE crm_phone_numbers SET cnam=COALESCE(NULLIF(?, \'\'), cnam) WHERE id=? AND workspace_id=? AND project_id=?', [input.cnam ? R.cleanCnam(input.cnam) : '', Number(ref), scope.workspaceId, scope.projectId]);
  if (kind === 'caller_id' && ref) await q('UPDATE crm_phone_numbers SET caller_id_verified=? WHERE id=? AND workspace_id=? AND project_id=?', [status === 'approved' ? 1 : 0, Number(ref), scope.workspaceId, scope.projectId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'phone.registration',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, `${R.REG_KINDS[kind]}: ${status}`]);
  return { kind, status };
}
// Ask the carrier for the A2P brand and campaign status we hold SIDs for. Read-only. Unknown words stay "pending".
export async function refreshRegistrations(scope) {
  const p = await providerFor(scope.workspaceId, scope.projectId);
  if (!p) fail(409, 'Telephony is off or this project has no Twilio connection');
  const regs = await q("SELECT * FROM crm_phone_registrations WHERE workspace_id=? AND project_id=? AND kind IN ('a2p_brand','a2p_campaign') AND provider_sid IS NOT NULL", [scope.workspaceId, scope.projectId]);
  const out = [];
  for (const r of regs) {
    let res; let err = '';
    try { res = r.kind === 'a2p_brand' ? await p.getBrandStatus(r.provider_sid) : await p.getCampaignStatus(r.provider_sid); } catch (e) { err = String(e.message).slice(0, 255); }
    if (err) { await q('UPDATE crm_phone_registrations SET last_error=?, last_checked_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [err, r.id, scope.workspaceId]); out.push({ kind: r.kind, error: err }); continue; }
    const st = R.regStatusFrom(res.status);
    await q("UPDATE crm_phone_registrations SET status=?, last_error=?, details=?, last_checked_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?",
      [st, String(res.failure_reason || '').slice(0, 255), JSON.stringify({ ...parseJson(r.details), provider_status: String(res.status || '').slice(0, 40) }), r.id, scope.workspaceId]);
    out.push({ kind: r.kind, status: st, provider_status: res.status });
  }
  return { checked: out.length, results: out };
}

// ---------- scripts + dialer queue ----------
export async function listScripts(scope) { return q('SELECT * FROM crm_call_scripts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name', [scope.workspaceId, scope.projectId]); }
export async function saveScript(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Script name' });
  const body = str(input.body, { max: 8000, min: 1, label: 'Script' });
  return tx(async (db) => {
    if (input.script_id) {
      const s = await db.get('SELECT id FROM crm_call_scripts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.script_id, 'Script'), scope.workspaceId, scope.projectId]);
      if (!s) fail(404, 'Script not found');
      if (await db.get('SELECT id FROM crm_call_scripts WHERE workspace_id=? AND project_id=? AND name=? AND id<>?', [scope.workspaceId, scope.projectId, name, s.id])) fail(409, 'A script with that name exists');
      await db.run('UPDATE crm_call_scripts SET name=?, body=? WHERE id=? AND workspace_id=?', [name, body, s.id, scope.workspaceId]);
      return { id: Number(s.id) };
    }
    if (await db.get('SELECT id FROM crm_call_scripts WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A script with that name exists');
    const r = await db.run('INSERT INTO crm_call_scripts (workspace_id, project_id, name, body) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, body]);
    return { id: r.insertId };
  });
}
export async function archiveScript(scope, input) {
  const r = await q('UPDATE crm_call_scripts SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.script_id, 'Script'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Script not found');
  return { archived: true };
}

// Power dialer: queue contacts, then take them one at a time. No auto-dial: the agent starts each call.
export async function queueContacts(scope, input) {
  const ids = (Array.isArray(input.contact_ids) ? input.contact_ids : String(input.contact_ids ?? input.contact_id ?? '').split(',')).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!ids.length || ids.length > 500) fail(400, 'Choose 1-500 contacts');
  let scriptId = null;
  if (input.script_id) { const s = await one('SELECT id FROM crm_call_scripts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.script_id, 'Script'), scope.workspaceId, scope.projectId]); if (!s) fail(404, 'Script not found'); scriptId = s.id; }
  return tx(async (db) => {
    const found = await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone<>'' AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    let pos = Number((await db.get("SELECT COALESCE(MAX(position),0) AS p FROM crm_dial_queue WHERE workspace_id=? AND project_id=?", [scope.workspaceId, scope.projectId])).p);
    let added = 0;
    for (const c of found) {
      if (await db.get("SELECT id FROM crm_dial_queue WHERE workspace_id=? AND project_id=? AND contact_id=? AND status='queued'", [scope.workspaceId, scope.projectId, c.id])) continue;
      await db.run('INSERT INTO crm_dial_queue (workspace_id, project_id, contact_id, script_id, assignee_id, position) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, scriptId, scope.userId ?? null, ++pos]);
      added++;
    }
    return { added, skipped: ids.length - added };
  });
}
export async function dialQueue(scope) {
  return q(`SELECT d.*, c.name AS contact_name, c.phone AS contact_phone, s.name AS script_name, s.body AS script_body
    FROM crm_dial_queue d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    LEFT JOIN crm_call_scripts s ON s.id=d.script_id AND s.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.status='queued' ORDER BY d.position LIMIT 200`, [scope.workspaceId, scope.projectId])
    .then((rows) => { if (!config.crm?.dialerOutcomes) for (const r of rows) { delete r.outcome_id; delete r.outcome_note; delete r.call_log_id; delete r.manual_action_id; delete r.outcome_sec; delete r.session_id; } return rows; }); // lane C: new columns stay out while the flag is off
}
export async function finishQueueItem(scope, input) {
  const status = ['done', 'skipped'].includes(input.status) ? input.status : fail(400, 'Status is done or skipped');
  const r = await q("UPDATE crm_dial_queue SET status=?, attempts=attempts+1, last_attempt_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND status='queued'", [status, idOf(input.queue_id, 'Queue item'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Queue item not found');
  return { status };
}

// ---------- reporting ----------
export async function callReport(scope, { range = '30d', viewer = null } = {}) {
  const days = RANGES[range] || 30;
  const rows = await q(`SELECT s.id, s.contact_id, s.direction, s.status, s.peer, s.started_at, s.duration_sec, IF(?, '', s.recording_url) AS recording_url, s.recording_sec, s.is_voicemail, s.ivr_path, s.textback_sent,
      n.label, n.e164, n.tracking_source${config.crm?.callReportV2 ? ', n.keyword' : ''}${REC.boxesOn() ? ', n.assigned_user_id' : ''}, c.name AS contact_name
    FROM crm_call_sessions s LEFT JOIN crm_phone_numbers n ON n.id=s.number_id AND n.workspace_id=s.workspace_id AND n.project_id=s.project_id
    LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id AND c.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) ORDER BY s.started_at DESC, s.id DESC LIMIT 500`, [await REC.playbackBlocked(scope), scope.workspaceId, scope.projectId, days]);
  const report = { range: RANGES[range] ? range : '30d', calls: rows, sources: R.groupBySource(rows), total: rows.length,
    missed: rows.filter((r) => r.status === 'missed').length, voicemails: rows.filter((r) => Number(r.is_voicemail)).length };
  if (config.crm?.callReportV2 || config.crm?.gbpCallTracking) report.v2 = await W92.reportV2(scope, days); // W9.2 GHL-751 / GHL-752: whole range, not the 500 listed
  if (VK.visitKeywordOn()) report.visit = await VK.visitReport(scope, days); // lane C GHL-751: the website visit and keyword behind each inbound call
  if (REC.playerOn()) report.calls = REC.withMedia(report.calls, viewer); // lane C GHL-046: a player address for each Twilio recording
  else if (REC.boxesOn()) report.calls = REC.hideVoicemails(report.calls, viewer); // GHL-758: another box's voicemail address is not listed either
  return report;
}
export async function contactSessions(scope, contactId, limit = 20) {
  return q(`SELECT id, direction, status, started_at, duration_sec, IF(?, '', recording_url) AS recording_url, recording_sec, is_voicemail FROM crm_call_sessions
    WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY started_at DESC, id DESC LIMIT ?`, [await REC.playbackBlocked(scope), scope.workspaceId, scope.projectId, Number(contactId), limit]);
}
