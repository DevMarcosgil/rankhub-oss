// src/crm/qr-plus.js - lane L (2026-11-13), behind CRM_QR_PLUS (default off): QR folders, bulk rename, bulk PNG/SVG download as one zip
// (D-A4-090) and one-click codes for a service's booking page and a rental listing (D-A4-087). Codes are counted through trigger links
// like every other counted code. Nothing is sent to anyone and nothing is deleted (folders are hidden, not removed).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { saveLink, reader } from './sites.js';
import { bookingKeyOf, customPath } from './calendar.js';
import { qrPng } from '../field/qr-png.js';
import { qrSvg } from '../field/qr.js';
import { zipStore } from '../util/zip-store.js';

const on = () => { if (!config.crm.qrPlus) fail(404, 'QR folders and bulk tools are not turned on'); };
const ids = (v, max = 100) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => Number(String(x).trim())).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, max);
const folderName = (v) => str(v, { max: 80, min: 1, label: 'Folder name' });

export async function listQrFolders(scope) {
  if (!config.crm.qrPlus) return [];
  return q('SELECT f.id, f.name, (SELECT COUNT(*) FROM crm_qr_codes c WHERE c.folder_id=f.id AND c.workspace_id=f.workspace_id AND c.project_id=f.project_id) AS codes FROM crm_qr_folders f WHERE f.workspace_id=? AND f.project_id=? AND f.archived_at IS NULL ORDER BY f.name, f.id LIMIT 200', [scope.workspaceId, scope.projectId]);
}
export async function createQrFolder(scope, input) {
  on();
  const name = folderName(input.name);
  return tx(async (db) => {
    if (await db.get('SELECT id FROM crm_qr_folders WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND LOWER(name)=LOWER(?) FOR UPDATE', [scope.workspaceId, scope.projectId, name])) fail(409, 'A folder with that name already exists');
    const r = await db.run('INSERT INTO crm_qr_folders (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, name]);
    await activity(db, scope, 'qr.folder_created', Number(r.insertId), name);
    return { id: Number(r.insertId), name };
  });
}
export async function archiveQrFolder(scope, input) {
  on();
  const id = idOf(input.folder_id, 'Folder');
  return tx(async (db) => {
    const r = await db.run('UPDATE crm_qr_folders SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Folder not found');
    await db.run('UPDATE crm_qr_codes SET folder_id=NULL WHERE folder_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    return { archived: true, id };
  });
}
export async function moveQr(scope, input) {
  on();
  const list = ids(input.qr_ids ?? input.qr_id);
  if (!list.length) fail(400, 'Choose at least one code');
  const raw = input.folder_id;
  const target = raw === '' || raw == null || raw === 'none' ? null : idOf(raw, 'Folder');
  return tx(async (db) => {
    if (target && !(await db.get('SELECT id FROM crm_qr_folders WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [target, scope.workspaceId, scope.projectId]))) fail(404, 'Folder not found');
    const r = await db.run(`UPDATE crm_qr_codes SET folder_id=? WHERE workspace_id=? AND project_id=? AND id IN (${list.map(() => '?').join(',')})`, [target, scope.workspaceId, scope.projectId, ...list]);
    if (!r.affectedRows) fail(404, 'QR code not found');
    return { moved: Number(r.affectedRows), folder_id: target };
  });
}
// Rename chosen codes: a find-and-replace in the name, or a prefix, or one new name for one code. All names are checked before any is changed.
export async function renameQr(scope, input) {
  on();
  const list = ids(input.qr_ids ?? input.qr_id);
  if (!list.length) fail(400, 'Choose at least one code');
  const rows = await q(`SELECT id, name FROM crm_qr_codes WHERE workspace_id=? AND project_id=? AND id IN (${list.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...list]);
  if (!rows.length) fail(404, 'QR code not found');
  const find = String(input.find ?? ''); const prefix = String(input.prefix ?? '');
  let next;
  if (input.name && rows.length === 1) next = rows.map((r) => [r.id, str(input.name, { max: 120, min: 1, label: 'Name' })]);
  else if (find) next = rows.map((r) => [r.id, str(r.name.split(find).join(String(input.replace ?? '')), { max: 120, min: 1, label: 'Name' })]);
  else if (prefix) next = rows.map((r) => [r.id, str(`${prefix}${r.name}`, { max: 120, min: 1, label: 'Name' })]);
  else fail(400, 'Give a new name, text to find, or a prefix');
  return tx(async (db) => {
    for (const [id, name] of next) await db.run('UPDATE crm_qr_codes SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, id, scope.workspaceId, scope.projectId]);
    return { renamed: next.length };
  });
}

// ---- bulk download: the files of up to 100 codes of this project, as png or svg, in one zip ----
export async function bulkDownload(scope, { ids: want, folder, format = 'png' }) {
  on();
  const fmt = format === 'svg' ? 'svg' : 'png';
  let rows;
  if (folder) rows = await q('SELECT id, name, target_url, payload FROM crm_qr_codes WHERE workspace_id=? AND project_id=? AND folder_id=? ORDER BY id LIMIT 100', [scope.workspaceId, scope.projectId, idOf(folder, 'Folder')]);
  else {
    const list = ids(want);
    if (!list.length) fail(400, 'Choose at least one code');
    rows = await q(`SELECT id, name, target_url, payload FROM crm_qr_codes WHERE workspace_id=? AND project_id=? AND id IN (${list.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...list]);
  }
  if (!rows.length) fail(404, 'No QR codes found');
  const entries = rows.map((r) => {
    const text = r.payload || r.target_url;
    const data = fmt === 'svg' ? Buffer.from(qrSvg(text, { scale: 10, border: 4, title: r.name })) : qrPng(text, { scale: 10, border: 4 });
    return { name: `${String(r.name).replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 60) || 'qr-code'}.${fmt}`, data };
  });
  return { zip: zipStore(entries), count: entries.length, format: fmt };
}

// ---- one-click codes for a service and a rental (D-A4-087) ----
export async function serviceChoices(scope) {
  if (!config.crm.qrPlus) return { services: [], rentals: [] };
  const services = await q(`SELECT s.id, s.name, c.name AS calendar_name FROM crm_services s JOIN crm_calendars c ON c.id=s.calendar_id AND c.workspace_id=s.workspace_id AND c.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.active=1 AND c.deleted_at IS NULL ORDER BY c.name, s.name LIMIT 300`, [scope.workspaceId, scope.projectId]);
  const rentals = await q('SELECT id, name FROM crm_rental_listings WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name LIMIT 300', [scope.workspaceId, scope.projectId]);
  return { services, rentals };
}
async function counted(scope, name, href, kind = 'url') {
  const l = await saveLink(scope, { name: `QR: ${name}`, target_url: `${config.appUrl}${href}` });
  const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, l.url, l.id, kind]);
  return { id: Number(r.insertId), target_url: l.url, link_id: l.id, kind };
}
export async function saveServiceQr(scope, input) {
  on();
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const svc = await one(`SELECT s.id, c.slug, c.token FROM crm_services s JOIN crm_calendars c ON c.id=s.calendar_id AND c.workspace_id=s.workspace_id AND c.project_id=s.project_id
    WHERE s.id=? AND s.workspace_id=? AND s.project_id=? AND s.active=1 AND c.deleted_at IS NULL`, [idOf(input.service_id, 'Service'), scope.workspaceId, scope.projectId]);
  if (!svc) fail(404, 'Service not found');
  const key = await bookingKeyOf(reader, scope.workspaceId, { create: true });
  const base = (key && svc.slug && customPath(key, svc.slug)) || `/b/${svc.token}`;
  const out = await counted(scope, name, `${base}?service=${svc.id}`);
  return { ...out, service_id: svc.id };
}
export async function saveRentalQr(scope, input) {
  on();
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const l = await one('SELECT id, token FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [idOf(input.listing_id, 'Rental'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Rental not found');
  const out = await counted(scope, name, `/r/${l.token}`);
  return { ...out, listing_id: l.id };
}
