// src/pm/assets.js — Property Management RF7: keys, signs, riders, lockboxes, keypads and remotes (spec route 15,
// migration 223, Decision 9). Who holds each one and since when, with the out / returned / lost / found / retired
// history in rf_asset_moves. No code is ever stored: there is no column for one. Task 1 holds the vocabulary.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, retryTx, businessTime } from '../field/store.js';
import { requirePropertyAccess, visiblePropertyIds } from './access.js';

export const ASSET_KINDS = ['key', 'sign', 'rider', 'lockbox', 'keypad', 'remote'];
export const KIND_LABELS = { key: 'Key', sign: 'Sign', rider: 'Sign rider', lockbox: 'Lockbox', keypad: 'Keypad', remote: 'Remote' };
export const ASSET_STATUSES = ['in', 'out', 'lost', 'retired'];
export const STATUS_LABELS = { in: 'In the office', out: 'Out', lost: 'Lost', retired: 'Retired' };
export const MOVE_ACTIONS = ['out', 'in', 'lost', 'found', 'retired'];
export const ACTION_LABELS = { out: 'Handed out', in: 'Returned', lost: 'Reported lost', found: 'Found', retired: 'Retired' };
// action -> the statuses it may start from and the status it leaves. 'out' from 'out' hands the item on to the next holder.
export const MOVES = {
  out: { from: ['in', 'out'], to: 'out' }, in: { from: ['out'], to: 'in' }, lost: { from: ['in', 'out'], to: 'lost' },
  found: { from: ['lost'], to: 'in' }, retired: { from: ['in', 'lost'], to: 'retired' },
};
const WHY = { in: 'it is already in the office', out: 'it is out with someone; return it first', lost: 'it is lost; mark it found first', retired: 'it is retired' };
export const LOG = 'listing';

export function assetKindOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!ASSET_KINDS.includes(s)) fail(400, `Kind must be one of: ${ASSET_KINDS.join(', ')}`);
  return s;
}
export function nextStatus(status, action) {
  const m = MOVES[action];
  if (!m) fail(400, `Move must be one of: ${MOVE_ACTIONS.join(', ')}`);
  if (!m.from.includes(status)) fail(409, `${ACTION_LABELS[action]} is not possible: ${WHY[status] || 'its status does not allow it'}`);
  return m.to;
}

const blank = (v) => v == null || String(v).trim() === '';

// 0 = office stock; else a live property this login may see.
async function propertyOn(db, scope, v) {
  if (blank(v) || String(v).trim() === '0') return 0;
  const pid = idOf(v, 'Property');
  await requirePropertyAccess(scope, pid);
  const p = await db.get('SELECT id, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  if (p.archived_at) fail(409, 'This property is archived. Restore it first.');
  return Number(p.id);
}
async function assetRow(db, scope, id, { lock = true } = {}) {
  const a = await db.get(`SELECT * FROM rf_assets WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Item'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Item not found');
  if (Number(a.property_id)) await requirePropertyAccess(scope, a.property_id, 'Item not found');
  return a;
}
const itemName = (a) => `${KIND_LABELS[a.kind] || a.kind} "${a.label}"`;

export async function addAsset(scope, input = {}) {
  const kind = assetKindOf(input.kind);
  const label = str(input.label, { max: 80, min: 1, label: 'Label' });
  const serial = str(input.serial, { max: 60, label: 'Serial' });
  return tx(async (db) => {
    const propertyId = await propertyOn(db, scope, input.property_id);
    let r;
    try {
      r = await db.run("INSERT INTO rf_assets (workspace_id, project_id, kind, label, serial, property_id, status, created_by) VALUES (?,?,?,?,?,?,'in',?)", [scope.workspaceId, scope.projectId, kind, label, serial, propertyId, scope.userId ?? null]);
    } catch (e) {
      if (e.errno === 1062) fail(409, `${KIND_LABELS[kind]} "${label}"${serial ? ` (${serial})` : ''} is already listed. Give it a serial to tell copies apart.`);
      throw e;
    }
    await writeLog(db, scope, null, LOG, `${KIND_LABELS[kind]} "${label}" added to the inventory`);
    await activity(db, scope, 'pm.asset.added', r.insertId, label);
    return { id: Number(r.insertId), kind, label, serial, status: 'in' };
  });
}
// One move: out (to a teammate, a contact or a typed name; out again hands it on), in, lost, found, retired.
export async function moveAsset(scope, input = {}) {
  const action = String(input.action ?? '').trim().toLowerCase();
  if (!MOVE_ACTIONS.includes(action)) fail(400, `Move must be one of: ${MOVE_ACTIONS.join(', ')}`);
  const note = str(input.note, { max: 300, label: 'Note' });
  return retryTx(async (db) => {
    const a = await assetRow(db, scope, input.asset_id);
    const next = nextStatus(a.status, action);
    let toUser = null; let toContact = null; let toText = ''; let holder = '';
    if (action === 'out') {
      if (!blank(input.to_user_id)) {
        const u = await db.get('SELECT id, name, email FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [idOf(input.to_user_id, 'Teammate'), scope.workspaceId]);
        if (!u) fail(404, 'That person is not on this workspace');
        toUser = Number(u.id); holder = u.name || u.email;
      } else if (!blank(input.to_contact_id)) {
        const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.to_contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
        if (!c) fail(404, 'Contact not found');
        toContact = Number(c.id); holder = c.name;
      } else { toText = str(input.to_text, { max: 160, label: 'Who has it' }); holder = toText; }
      if (!holder) fail(400, 'Say who has it: a teammate, a contact or a name');
    }
    const propertyId = blank(input.property_id) ? Number(a.property_id) : await propertyOn(db, scope, input.property_id);
    await db.run('INSERT INTO rf_asset_moves (workspace_id, project_id, asset_id, action, to_user_id, to_contact_id, to_text, property_id, note, moved_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, a.id, action, toUser, toContact, toText, propertyId, note, scope.userId ?? null]);
    await db.run('UPDATE rf_assets SET status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [next, a.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, null, LOG, `${itemName(a)} ${ACTION_LABELS[action].toLowerCase()}${holder ? ` to ${holder}` : ''}`);
    await activity(db, scope, `pm.asset.${action}`, a.id, a.label);
    return { id: Number(a.id), status: next, action };
  });
}

// ---------- reads ----------
const HOLDER = "COALESCE(u.name, u.email, c.name, m.to_text, '')";
export async function listAssets(scope, input = {}) {
  const where = ['a.workspace_id=?', 'a.project_id=?']; const args = [scope.workspaceId, scope.projectId];
  const ids = await visiblePropertyIds(scope);
  if (ids) { const list = [...ids]; where.push(list.length ? `(a.property_id=0 OR a.property_id IN (${list.map(() => '?').join(',')}))` : 'a.property_id=0'); args.push(...list); }
  const status = String(input.status || 'active');
  if (status === 'active') where.push("a.status IN ('in','out','lost')");
  else if (ASSET_STATUSES.includes(status)) { where.push('a.status=?'); args.push(status); }
  else if (status !== 'all') fail(400, 'Status must be active, all, in, out, lost or retired');
  if (!blank(input.property_id)) { where.push('a.property_id=?'); args.push(Number(input.property_id) || 0); }
  if (!blank(input.kind)) { where.push('a.kind=?'); args.push(assetKindOf(input.kind)); }
  const rows = await q(`SELECT a.*, p.name AS property_name, m.moved_at AS last_moved_at, ${HOLDER} AS last_holder
    FROM rf_assets a LEFT JOIN pm_properties p ON p.id=a.property_id
    LEFT JOIN rf_asset_moves m ON m.id=(SELECT MAX(x.id) FROM rf_asset_moves x WHERE x.asset_id=a.id)
    LEFT JOIN users u ON u.id=m.to_user_id LEFT JOIN crm_contacts c ON c.id=m.to_contact_id
    WHERE ${where.join(' AND ')} ORDER BY a.kind, a.label, a.serial, a.id LIMIT 500`, args);
  return rows.map((r) => ({
    id: Number(r.id), kind: r.kind, kind_label: KIND_LABELS[r.kind] || r.kind, label: r.label, serial: r.serial || '', property_id: Number(r.property_id), property_name: r.property_name || '',
    status: r.status, status_label: STATUS_LABELS[r.status] || r.status, holder: r.status === 'out' ? r.last_holder || '' : '', since: r.last_moved_at ? businessTime(r.last_moved_at) : '',
  }));
}
export async function assetHistory(scope, assetId) {
  const a = await assetRow({ get: one }, scope, assetId, { lock: false });
  const rows = await q(`SELECT m.*, ${HOLDER} AS holder, mb.name AS moved_by_name, p.name AS property_name FROM rf_asset_moves m
    LEFT JOIN users u ON u.id=m.to_user_id LEFT JOIN crm_contacts c ON c.id=m.to_contact_id LEFT JOIN users mb ON mb.id=m.moved_by LEFT JOIN pm_properties p ON p.id=m.property_id
    WHERE m.asset_id=? AND m.workspace_id=? ORDER BY m.id DESC LIMIT 500`, [a.id, scope.workspaceId]);
  return rows.map((m) => ({ id: Number(m.id), action: m.action, action_label: ACTION_LABELS[m.action] || m.action, holder: m.action === 'out' ? m.holder || '' : '',
    property_name: m.action === 'out' ? m.property_name || '' : '', note: m.note || '', when: businessTime(m.moved_at), moved_by_name: m.moved_by_name || '' }));
}
