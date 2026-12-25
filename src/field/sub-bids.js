// src/field/sub-bids.js — Field sub bidding (migration 246; spec docs/program/research-buildingconnected-planhub-2026-10-08.md M1-M8).
//   Scope package on a job (trade, checklist, photos and files, due date, job walk) -> invite subs from the office's own directory
//   by trade and radius -> each sub opens /share/bid/<token> (no login), says whether it will bid, and sends a base bid with
//   per-item include/exclude, alternates and a lead time -> side-by-side leveling on the job -> one-click award that creates a
//   field_work_orders row and marks the other bids not awarded.
// Rules kept here:
//   * The portal token is never stored: field_scope_invites.token_hash is its SHA-256. A link is shown once (or mailed once).
//   * Nothing is sent unless crm_workspace_settings.outbound_email is ON (src/crm/doc-email.js outboundEmailOn) and the mail goes
//     through src/integrations/mail.js sendMail. No new sender.
//   * Prices live only on field_scope_bids / field_scope_bid_items, read by money.view. The work order carries none (work-orders.js),
//     the Job Log lines carry none, and the public page shows a sub nobody else's bid.
//   * Every query is scoped by workspace_id + project_id. The public functions take the invite row and use ITS workspace/project.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, emailOf } from '../crm/store.js';
import { writeLog, lockJob, businessDay } from './store.js';
import { requireJobAccess, requirePhotoAccess } from './job-access.js';
import * as team from './team.js';
import { whenOf, insertWorkOrder } from './work-orders.js';
import { etParts } from './calendar.js';
import { outboundEmailOn } from '../crm/doc-email.js';
import { sendMail } from '../integrations/mail.js';
import { w9OnFile, W9_LIVE } from '../books/vendors.js';
import { readThumb } from './photos.js';
import { documentBytes } from './documents.js';
import { stripMetadata } from './exif-strip.js';
import { cityOf } from './address.js';
import { config } from '../config.js';
import { newBidToken, hashBidToken, TOKEN_RE, centsOf, haversineMiles, tradesOf, tradeMatches, complianceOf, levelBids, inviteEmail } from './sub-bids-core.js';

export const PACKAGE_STATUSES = ['draft', 'open', 'closed', 'awarded'];
export const INVITE_LABELS = { invited: 'Invited', viewed: 'Opened', will_bid: 'Will bid', declined: 'Declined', bid_in: 'Bid in', awarded: 'Awarded', not_awarded: 'Not awarded' };
export const OFF_DETAIL = 'Outbound email is off (Email settings)';
const MAX_ITEMS = 60;
const etLocal = (d) => { if (!d) return ''; const p = etParts(new Date(d)); return `${p.date}T${p.time}`; };
const etText = (d) => (d ? `${etLocal(d).replace('T', ' ')} ET` : '');
const flag = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const list = (v) => (v == null || v === '' ? [] : [].concat(v));
const bidLink = (token) => `${String(config.appUrl || '').replace(/\/+$/, '')}/share/bid/${token}`;
const inList = (a) => a.map(() => '?').join(',');

// ---------------------------------------------------------------- directory (M2)
const subOut = (r, compliance = null, extra = {}) => ({
  id: Number(r.id), name: r.name, company: r.company || '', email: r.email || '', phone: r.phone || '', trades: tradesOf(r.trades), lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng),
  radius_mi: Number(r.radius_mi) || 0, vendor_id: Number(r.vendor_id) || 0, archived: !!r.archived_at, compliance, ...extra,
});
const coord = (v, label, lim) => {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n) || Math.abs(n) > lim) fail(400, `${label} must be a number between -${lim} and ${lim}`);
  return Math.round(n * 1e6) / 1e6;
};

// Compliance badges for a set of directory rows (the linked Books vendor decides). Map sub id -> compliance.
async function complianceMap(scope, subs) {
  const vendorIds = [...new Set(subs.map((s) => Number(s.vendor_id)).filter((n) => n > 0))];
  const vendors = vendorIds.length
    ? await q(`SELECT v.id, v.coi_expires_on, v.license_expires_on, v.w9_document_id, ${W9_LIVE} AS w9_live FROM books_vendors v WHERE v.workspace_id=? AND v.project_id=? AND v.id IN (${inList(vendorIds)})`, [scope.workspaceId, scope.projectId, ...vendorIds])
    : [];
  const byId = new Map(vendors.map((v) => [Number(v.id), { ...v, w9_on_file: w9OnFile(v) }]));
  const today = businessDay().date;
  return new Map(subs.map((s) => [Number(s.id), complianceOf(byId.get(Number(s.vendor_id)) || null, today)]));
}

export async function listSubs(scope, { trade = '', archived = false } = {}) {
  const rows = await q(`SELECT * FROM field_sub_directory WHERE workspace_id=? AND project_id=?${archived ? '' : ' AND archived_at IS NULL'} ORDER BY name, id LIMIT 1000`, [scope.workspaceId, scope.projectId]);
  const comp = await complianceMap(scope, rows);
  return rows.filter((r) => tradeMatches(r.trades, trade)).map((r) => subOut(r, comp.get(Number(r.id))));
}

export async function saveSub(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const email = emailOf(input.email) || '';
  const trades = tradesOf(input.trades);
  const lat = coord(input.lat, 'Latitude', 90); const lng = coord(input.lng, 'Longitude', 180);
  if ((lat == null) !== (lng == null)) fail(400, 'Type both latitude and longitude, or neither');
  const radius = input.radius_mi == null || input.radius_mi === '' ? 0 : Number(input.radius_mi);
  if (!Number.isInteger(radius) || radius < 0 || radius > 1000) fail(400, 'Service radius is 0 to 1000 miles');
  const vendorId = input.vendor_id == null || input.vendor_id === '' || input.vendor_id === '0' ? 0 : idOf(input.vendor_id, 'Vendor');
  const f = [name, str(input.company, { max: 120, label: 'Company' }), email, str(input.phone, { max: 40, label: 'Phone' }), trades.join(', '), lat, lng, radius, vendorId];
  return tx(async (db) => {
    if (vendorId && !(await db.get('SELECT id FROM books_vendors WHERE id=? AND workspace_id=? AND project_id=?', [vendorId, scope.workspaceId, scope.projectId]))) fail(404, 'Vendor not found');
    if (input.id != null && input.id !== '') {
      const id = idOf(input.id, 'Subcontractor');
      const r = await db.run('UPDATE field_sub_directory SET name=?, company=?, email=?, phone=?, trades=?, lat=?, lng=?, radius_mi=?, vendor_id=? WHERE id=? AND workspace_id=? AND project_id=?', [...f, id, scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Subcontractor not found');
      return { id };
    }
    const r = await db.run('INSERT INTO field_sub_directory (workspace_id, project_id, name, company, email, phone, trades, lat, lng, radius_mi, vendor_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...f]);
    return { id: r.insertId };
  });
}

export async function archiveSub(scope, { id } = {}) {
  const r = await q('UPDATE field_sub_directory SET archived_at=COALESCE(archived_at, NOW(3)) WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Subcontractor'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Subcontractor not found');
  return { id: Number(id) };
}

// Directory subs for a package: trade match and, when both points are known, within the radius (the request's radius, else the
// sub's own service radius, else no limit). A sub without a point is kept and shown with an unknown distance.
export async function suggestSubs(scope, packageId, { radius_mi = null } = {}) {
  const pkg = await packageRow(scope, packageId);
  const job = await one('SELECT lat, lng FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [pkg.job_id, scope.workspaceId, scope.projectId]);
  const asked = radius_mi == null || radius_mi === '' ? null : Number(radius_mi);
  if (asked != null && (!Number.isFinite(asked) || asked < 0)) fail(400, 'Radius must be a number of miles');
  const subs = await listSubs(scope, { trade: pkg.trade });
  const invited = new Set((await q('SELECT sub_id FROM field_scope_invites WHERE workspace_id=? AND project_id=? AND package_id=?', [scope.workspaceId, scope.projectId, pkg.id])).map((r) => Number(r.sub_id)));
  const out = [];
  for (const s of subs) {
    const miles = haversineMiles(job, s);
    const limit = asked != null ? asked : (s.radius_mi || null);
    if (miles != null && limit != null && limit > 0 && miles > limit) continue;
    out.push({ ...s, miles, invited: invited.has(s.id) });
  }
  out.sort((a, b) => (a.miles ?? 1e9) - (b.miles ?? 1e9) || a.name.localeCompare(b.name));
  return { job_has_point: job?.lat != null && job?.lng != null, subs: out };
}

// ---------------------------------------------------------------- packages (M1)
const KIND_ALT = /^\s*(?:alt(?:ernate)?\s*[:\-]|\+\+)\s*/i;
// Textarea -> [{kind, label}]. A line starting "ALT:" / "Alternate -" / "++" is an alternate; blank lines are dropped.
export function itemsOf(text) {
  const lines = (Array.isArray(text) ? text : String(text ?? '').split(/\r?\n/)).map((l) => String(l).trim()).filter(Boolean);
  const out = lines.map((l) => (KIND_ALT.test(l) ? { kind: 'alternate', label: l.replace(KIND_ALT, '').trim() } : { kind: 'base', label: l.replace(/^[-*•]\s*/, '').trim() })).filter((i) => i.label);
  if (out.length > MAX_ITEMS) fail(400, `A package has at most ${MAX_ITEMS} checklist lines`);
  for (const i of out) if (i.label.length > 200) fail(400, 'A checklist line is 200 characters at most');
  return out;
}

async function packageRow(scope, id, db = null) {
  const row = await (db ? db.get.bind(db) : one)('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Package'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Package not found');
  await requireJobAccess(scope, row.job_id, 'Package not found');
  return row;
}
const pkgOut = (p) => ({
  id: Number(p.id), job_id: Number(p.job_id), title: p.title, trade: p.trade || '', description: p.description || '', how_to: p.how_to || '', terms: p.terms || '', status: p.status,
  due_at: p.due_at, due_local: etLocal(p.due_at), due_text: etText(p.due_at), walk_at: p.walk_at, walk_local: etLocal(p.walk_at), walk_text: etText(p.walk_at),
  awarded_bid_id: p.awarded_bid_id == null ? null : Number(p.awarded_bid_id), work_order_id: p.work_order_id == null ? null : Number(p.work_order_id), revision: Number(p.revision),
});

async function attach(db, scope, job, pkgId, photoIds, docIds) {
  const photos = [...new Set(photoIds.map((x) => idOf(String(x).trim(), 'Photo')))]; const docs = [...new Set(docIds.map((x) => idOf(String(x).trim(), 'Document')))];
  // Server-side: attaching shares these with outside subs. Documents need documents.view (the Documents tab rule); photos follow the
  // same per-job access as the Photos pages (an assigned-only role cannot attach a photo of a job it cannot see).
  if (docs.length) await team.requirePerm(scope, 'documents.view', 'Attaching documents to a scope package');
  for (const id of photos) await requirePhotoAccess(scope, id);
  if (photos.length) {
    const n = await db.get(`SELECT COUNT(*) AS n FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND id IN (${inList(photos)})`, [scope.workspaceId, scope.projectId, job.id, ...photos]);
    if (Number(n.n) !== photos.length) fail(404, 'Photo not found on this job');
  }
  if (docs.length) {
    const n = await db.get(`SELECT COUNT(*) AS n FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND archived_at IS NULL AND id IN (${inList(docs)})`, [scope.workspaceId, scope.projectId, job.id, ...docs]);
    if (Number(n.n) !== docs.length) fail(404, 'Document not found on this job');
  }
  for (const [kind, ids] of [['photo', photos], ['document', docs]]) for (const id of ids) await db.run('INSERT IGNORE INTO field_scope_files (workspace_id, project_id, package_id, kind, ref_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, pkgId, kind, id]);
}

export async function createPackage(scope, input = {}) {
  const f = {
    title: str(input.title, { max: 160, min: 1, label: 'Title' }), trade: str(input.trade, { max: 60, label: 'Trade' }).toLowerCase(),
    description: str(input.description, { max: 5000, label: 'Description' }), how_to: str(input.how_to, { max: 5000, label: 'How we want it done' }), terms: str(input.terms, { max: 3000, label: 'Terms' }),
    due_at: whenOf(input.due_at, 'Bids due'), walk_at: whenOf(input.walk_at, 'Job walk'),
  };
  const items = itemsOf(input.items);
  if (!items.some((i) => i.kind === 'base')) fail(400, 'Add at least one scope line for the subs to price');
  return tx(async (db) => {
    const job = await lockJob(db, scope, input.job_id);
    const r = await db.run('INSERT INTO field_scope_packages (workspace_id, project_id, job_id, title, trade, description, how_to, terms, due_at, walk_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, f.title, f.trade, f.description, f.how_to, f.terms, f.due_at, f.walk_at, scope.userId || null]);
    let pos = 0;
    for (const it of items) await db.run('INSERT INTO field_scope_items (workspace_id, project_id, package_id, position, kind, label) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.insertId, pos++, it.kind, it.label]);
    await attach(db, scope, job, r.insertId, list(input.photo_ids).flatMap((v) => String(v).split(',')).filter(Boolean), list(input.document_ids).flatMap((v) => String(v).split(',')).filter(Boolean));
    await writeLog(db, scope, job.id, 'sub_bid', `Scope package #${r.insertId} "${f.title}" created${f.trade ? ` (${f.trade})` : ''}`, { source: 'app' });
    return { id: r.insertId, job_id: Number(job.id) };
  });
}

// Text, dates and (while nobody is invited) the checklist. Revision guard like work orders.
export async function updatePackage(scope, input = {}) {
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.package_id ?? input.id, 'Package'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Package not found');
    await requireJobAccess(scope, row.job_id, 'Package not found');
    if (row.status === 'awarded') fail(409, 'An awarded package is closed to changes.');
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(row.revision)) fail(409, 'This package changed since the page loaded. Reload it and try again.');
    const pick = (k, label, max) => (input[k] === undefined ? row[k] ?? '' : str(input[k], { max, label }));
    const next = {
      title: input.title === undefined ? row.title : str(input.title, { max: 160, min: 1, label: 'Title' }), trade: input.trade === undefined ? row.trade : str(input.trade, { max: 60, label: 'Trade' }).toLowerCase(),
      description: pick('description', 'Description', 5000), how_to: pick('how_to', 'How we want it done', 5000), terms: pick('terms', 'Terms', 3000),
      due_at: input.due_at === undefined ? row.due_at : whenOf(input.due_at, 'Bids due'), walk_at: input.walk_at === undefined ? row.walk_at : whenOf(input.walk_at, 'Job walk'),
    };
    if (input.items !== undefined) {
      const invites = await db.get('SELECT COUNT(*) AS n FROM field_scope_invites WHERE workspace_id=? AND project_id=? AND package_id=?', [scope.workspaceId, scope.projectId, row.id]);
      if (Number(invites.n)) fail(409, 'The checklist is locked once subs are invited (their bids point at its lines). Make a new package to change it.');
      const items = itemsOf(input.items);
      if (!items.some((i) => i.kind === 'base')) fail(400, 'Add at least one scope line for the subs to price');
      await db.run('DELETE FROM field_scope_items WHERE workspace_id=? AND project_id=? AND package_id=?', [scope.workspaceId, scope.projectId, row.id]);
      let pos = 0;
      for (const it of items) await db.run('INSERT INTO field_scope_items (workspace_id, project_id, package_id, position, kind, label) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, pos++, it.kind, it.label]);
    }
    if (input.photo_ids !== undefined || input.document_ids !== undefined) {
      const job = await lockJob(db, scope, row.job_id);
      await db.run('DELETE FROM field_scope_files WHERE workspace_id=? AND project_id=? AND package_id=?', [scope.workspaceId, scope.projectId, row.id]);
      await attach(db, scope, job, row.id, list(input.photo_ids).flatMap((v) => String(v).split(',')).filter(Boolean), list(input.document_ids).flatMap((v) => String(v).split(',')).filter(Boolean));
    }
    await db.run('UPDATE field_scope_packages SET title=?, trade=?, description=?, how_to=?, terms=?, due_at=?, walk_at=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',
      [next.title, next.trade, next.description, next.how_to, next.terms, next.due_at, next.walk_at, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'sub_bid', `Scope package #${row.id} "${next.title}" updated`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1 };
  });
}

// open <-> closed. Awarded is set only by awardBid.
export async function setPackageStatus(scope, { package_id, status } = {}) {
  if (!['open', 'closed'].includes(String(status))) fail(400, 'Status must be open or closed');
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(package_id, 'Package'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Package not found');
    await requireJobAccess(scope, row.job_id, 'Package not found');
    if (row.status === 'awarded') fail(409, 'This package is awarded.');
    await db.run('UPDATE field_scope_packages SET status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, 'sub_bid', `Scope package #${row.id} "${row.title}" ${status === 'open' ? 'opened for bids' : 'closed to new bids'}`, { source: 'app' });
    return { id: Number(row.id), status };
  });
}

export async function listPackages(scope, { job_id } = {}) {
  const jobId = idOf(job_id, 'Job');
  await requireJobAccess(scope, jobId);
  const rows = await q(`SELECT p.*, (SELECT COUNT(*) FROM field_scope_invites i WHERE i.workspace_id=p.workspace_id AND i.project_id=p.project_id AND i.package_id=p.id AND i.revoked_at IS NULL) AS invites,
      (SELECT COUNT(*) FROM field_scope_bids b WHERE b.workspace_id=p.workspace_id AND b.project_id=p.project_id AND b.package_id=p.id) AS bids
    FROM field_scope_packages p WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? ORDER BY p.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, jobId]);
  return rows.map((p) => ({ ...pkgOut(p), invites: Number(p.invites), bids: Number(p.bids) }));
}

async function itemsFor(scope, packageId) {
  return (await q('SELECT id, position, kind, label FROM field_scope_items WHERE workspace_id=? AND project_id=? AND package_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId, packageId]))
    .map((r) => ({ id: Number(r.id), kind: r.kind, label: r.label }));
}

// One package for the office: checklist, files, invites (no tokens) with compliance, and — only with money.view — the bids and the leveling.
export async function readPackage(scope, id, { money = false } = {}) {
  const p = await packageRow(scope, id);
  const items = await itemsFor(scope, p.id);
  const files = await q('SELECT kind, ref_id FROM field_scope_files WHERE workspace_id=? AND project_id=? AND package_id=? ORDER BY id', [scope.workspaceId, scope.projectId, p.id]);
  const photoIds = files.filter((f) => f.kind === 'photo').map((f) => Number(f.ref_id)); const docIds = files.filter((f) => f.kind === 'document').map((f) => Number(f.ref_id));
  const photos = photoIds.length ? await q(`SELECT id, caption, stage FROM field_photos WHERE workspace_id=? AND project_id=? AND id IN (${inList(photoIds)})`, [scope.workspaceId, scope.projectId, ...photoIds]) : [];
  const docs = docIds.length ? await q(`SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND id IN (${inList(docIds)})`, [scope.workspaceId, scope.projectId, ...docIds]) : [];
  const inv = await q(`SELECT i.*, s.name AS sub_name, s.company, s.email, s.phone, s.vendor_id, s.trades, s.lat, s.lng, s.radius_mi, s.archived_at FROM field_scope_invites i JOIN field_sub_directory s ON s.id=i.sub_id AND s.workspace_id=i.workspace_id AND s.project_id=i.project_id
    WHERE i.workspace_id=? AND i.project_id=? AND i.package_id=? ORDER BY i.id`, [scope.workspaceId, scope.projectId, p.id]);
  const comp = await complianceMap(scope, inv.map((r) => ({ id: r.sub_id, vendor_id: r.vendor_id })));
  const bidRows = money ? await q('SELECT * FROM field_scope_bids WHERE workspace_id=? AND project_id=? AND package_id=? ORDER BY id', [scope.workspaceId, scope.projectId, p.id]) : [];
  const lines = bidRows.length ? await q(`SELECT bid_id, item_id, included, price_cents FROM field_scope_bid_items WHERE workspace_id=? AND project_id=? AND bid_id IN (${inList(bidRows)})`, [scope.workspaceId, scope.projectId, ...bidRows.map((b) => b.id)]) : [];
  const bidOf = new Map(bidRows.map((b) => [Number(b.invite_id), b]));
  const invites = inv.map((r) => {
    const b = bidOf.get(Number(r.id));
    return {
      id: Number(r.id), sub_id: Number(r.sub_id), sub: r.company ? `${r.sub_name} (${r.company})` : r.sub_name, name: r.sub_name, company: r.company || '', email: r.email || '', status: r.status, status_label: INVITE_LABELS[r.status] || r.status,
      email_status: r.email_status, email_detail: r.email_detail || '', decline_reason: r.decline_reason || '', views: Number(r.views), revoked: !!r.revoked_at, compliance: comp.get(Number(r.sub_id)),
      bid_id: b ? Number(b.id) : null, bid_status: b ? b.status : null,
    };
  });
  let leveling = null; let bids = [];
  if (money) {
    bids = bidRows.map((b) => { const iv = invites.find((x) => x.id === Number(b.invite_id)); return { id: Number(b.id), invite_id: Number(b.invite_id), sub: iv ? iv.sub : '', base_bid_cents: Number(b.base_bid_cents), lead_time_days: b.lead_time_days == null ? null : Number(b.lead_time_days), note: b.note || '', status: b.status, submitted_at: b.submitted_at, revision: Number(b.revision), compliance: iv ? iv.compliance : null, lines: lines.filter((l) => Number(l.bid_id) === Number(b.id)) }; });
    leveling = levelBids(items, bids);
  }
  return { ...pkgOut(p), items, photos: photos.map((x) => ({ id: Number(x.id), caption: x.caption || '', stage: x.stage })), documents: docs.map((x) => ({ id: Number(x.id), name: x.name })), invites, bids, leveling, money };
}

// ---------------------------------------------------------------- invites (M2, M4, S4)
// Sends one invite email only when the workspace's outbound_email switch is ON. Returns { email_status, email_detail }.
export async function deliverInvite(scope, { sub, pkg, link }, { send = sendMail } = {}) {
  if (!sub.email) return { email_status: 'blocked', email_detail: 'No email address on file' };
  if (!(await outboundEmailOn(null, scope.workspaceId))) return { email_status: 'blocked', email_detail: OFF_DETAIL };
  const ws = await one('SELECT name FROM workspaces WHERE id=?', [scope.workspaceId]);
  const msg = inviteEmail({ business: ws?.name || '', sub, pkg, link });
  const r = await send({ to: sub.email, subject: msg.subject, text: msg.text });
  return r && r.sent ? { email_status: 'sent', email_detail: '' } : { email_status: 'failed', email_detail: String(r?.reason || 'Not sent').slice(0, 200) };
}
async function recordDelivery(scope, inviteId, d) {
  await q('UPDATE field_scope_invites SET email_status=?, email_detail=? WHERE id=? AND workspace_id=? AND project_id=?', [d.email_status, d.email_detail || '', inviteId, scope.workspaceId, scope.projectId]);
}

// Invite directory subs. Returns each sub's one-time link; the link is not stored and cannot be shown again (regenerateLink makes a new one).
export async function inviteSubs(scope, { package_id, sub_ids } = {}, opts = {}) {
  const ids = [...new Set(list(sub_ids).flatMap((v) => String(v).split(',')).filter(Boolean).map((v) => idOf(String(v).trim(), 'Subcontractor')))];
  if (!ids.length) fail(400, 'Pick at least one subcontractor');
  if (ids.length > 50) fail(400, 'Invite at most 50 subcontractors at once');
  const made = await tx(async (db) => {
    const row = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(package_id, 'Package'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Package not found');
    await requireJobAccess(scope, row.job_id, 'Package not found');
    if (!['draft', 'open'].includes(row.status)) fail(409, `This package is ${row.status}; invites go out while it is draft or open.`);
    const out = [];
    for (const id of ids) {
      const sub = await db.get('SELECT * FROM field_sub_directory WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
      if (!sub) fail(404, 'Subcontractor not found');
      const existing = await db.get('SELECT id FROM field_scope_invites WHERE package_id=? AND sub_id=? AND workspace_id=? AND project_id=?', [row.id, id, scope.workspaceId, scope.projectId]);
      if (existing) { out.push({ invite_id: Number(existing.id), sub, link: null, already: true }); continue; }
      const token = newBidToken();
      const r = await db.run('INSERT INTO field_scope_invites (workspace_id, project_id, package_id, sub_id, token_hash, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, id, hashBidToken(token), scope.userId || null]);
      out.push({ invite_id: r.insertId, sub, link: bidLink(token) });
    }
    if (row.status === 'draft') await db.run("UPDATE field_scope_packages SET status='open', revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [row.id, scope.workspaceId, scope.projectId]);
    const fresh = out.filter((o) => !o.already).length;
    if (fresh) await writeLog(db, scope, row.job_id, 'sub_bid', `${fresh} sub${fresh === 1 ? '' : 's'} invited to bid on package #${row.id} "${row.title}"`, { source: 'app' });
    return { pkg: row, out };
  });
  const results = [];
  for (const o of made.out) {
    if (o.already) { results.push({ invite_id: o.invite_id, sub: o.sub.name, link: null, already: true, email_status: null, email_detail: 'Already invited' }); continue; }
    let d; try { d = await deliverInvite(scope, { sub: o.sub, pkg: made.pkg, link: o.link }, opts); } catch (e) { d = { email_status: 'failed', email_detail: String(e.message || e).slice(0, 200) }; }
    await recordDelivery(scope, o.invite_id, d);
    results.push({ invite_id: o.invite_id, sub: o.sub.name, link: o.link, ...d });
  }
  return { package_id: Number(made.pkg.id), invites: results };
}

// Issues a new link for an invite (the old one stops working at once). Optionally mails it through the same gated path.
export async function regenerateLink(scope, { invite_id, send = false } = {}, opts = {}) {
  // The new link opens the sub portal, which shows the sub's own bid amount: only a login that may see prices can mint one.
  await team.requirePerm(scope, 'money.view', 'Making a new bid link (the page shows the bid price)');
  const token = newBidToken();
  const found = await tx(async (db) => {
    const inv = await db.get('SELECT * FROM field_scope_invites WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(invite_id, 'Invite'), scope.workspaceId, scope.projectId]);
    if (!inv) fail(404, 'Invite not found');
    const pkg = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=?', [inv.package_id, scope.workspaceId, scope.projectId]);
    if (!pkg) fail(404, 'Package not found');
    await requireJobAccess(scope, pkg.job_id, 'Package not found');
    if (pkg.status === 'awarded') fail(409, 'This package is awarded.');
    const sub = await db.get('SELECT * FROM field_sub_directory WHERE id=? AND workspace_id=? AND project_id=?', [inv.sub_id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE field_scope_invites SET token_hash=?, revoked_at=NULL WHERE id=? AND workspace_id=? AND project_id=?', [hashBidToken(token), inv.id, scope.workspaceId, scope.projectId]);
    return { inv, pkg, sub };
  });
  const link = bidLink(token);
  let d = null;
  if (flag(send) && found.sub) { d = await deliverInvite(scope, { sub: found.sub, pkg: found.pkg, link }, opts); await recordDelivery(scope, found.inv.id, d); }
  return { invite_id: Number(found.inv.id), link, ...(d || {}) };
}

export async function revokeInvite(scope, { invite_id } = {}) {
  return tx(async (db) => {
    const inv = await db.get('SELECT * FROM field_scope_invites WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(invite_id, 'Invite'), scope.workspaceId, scope.projectId]);
    if (!inv) fail(404, 'Invite not found');
    const pkg = await db.get('SELECT job_id, status FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=?', [inv.package_id, scope.workspaceId, scope.projectId]);
    if (!pkg) fail(404, 'Package not found');
    await requireJobAccess(scope, pkg.job_id, 'Package not found');
    await db.run('UPDATE field_scope_invites SET revoked_at=COALESCE(revoked_at, NOW(3)) WHERE id=? AND workspace_id=? AND project_id=?', [inv.id, scope.workspaceId, scope.projectId]);
    return { invite_id: Number(inv.id) };
  });
}

// ---------------------------------------------------------------- public portal (M3, M4): no scope, the token is the credential
// null when the token is malformed, unknown or revoked, so the caller answers 404.
export async function readInvite(token) {
  const t = String(token ?? '');
  if (!TOKEN_RE.test(t)) return null;
  return one('SELECT * FROM field_scope_invites WHERE token_hash=? AND revoked_at IS NULL', [hashBidToken(t)]);
}
const pscope = (inv) => ({ workspaceId: inv.workspace_id, projectId: inv.project_id });

// The only data a sub sees: its own package, checklist, files, and its own response/bid. Never another invite or bid, a street address or a customer name.
export async function portalView(inv) {
  const s = pscope(inv);
  const p = await one('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=?', [inv.package_id, s.workspaceId, s.projectId]);
  if (!p) return null;
  const items = await itemsFor(s, p.id);
  const job = await one('SELECT address, type FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job_id, s.workspaceId, s.projectId]);
  const files = await q('SELECT kind, ref_id FROM field_scope_files WHERE workspace_id=? AND project_id=? AND package_id=?', [s.workspaceId, s.projectId, p.id]);
  const photoIds = files.filter((f) => f.kind === 'photo').map((f) => Number(f.ref_id)); const docIds = files.filter((f) => f.kind === 'document').map((f) => Number(f.ref_id));
  const photos = photoIds.length ? await q(`SELECT id, caption FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND id IN (${inList(photoIds)}) ORDER BY id`, [s.workspaceId, s.projectId, p.job_id, ...photoIds]) : [];
  const docs = docIds.length ? await q(`SELECT id, name, size_bytes FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND archived_at IS NULL AND id IN (${inList(docIds)}) ORDER BY id`, [s.workspaceId, s.projectId, p.job_id, ...docIds]) : [];
  const bid = await one('SELECT * FROM field_scope_bids WHERE invite_id=? AND workspace_id=? AND project_id=?', [inv.id, s.workspaceId, s.projectId]);
  const lines = bid ? await q('SELECT item_id, included, price_cents FROM field_scope_bid_items WHERE bid_id=? AND workspace_id=? AND project_id=?', [bid.id, s.workspaceId, s.projectId]) : [];
  const business = (await one('SELECT name FROM workspaces WHERE id=?', [s.workspaceId]))?.name || 'Our team';
  const pastDue = !!p.due_at && new Date(p.due_at) < new Date();
  const decided = ['awarded', 'not_awarded'].includes(inv.status);
  const accepting = p.status === 'open' && !pastDue && !decided;
  const closedReason = accepting ? '' : decided ? '' : p.status === 'awarded' ? 'This package has been awarded.' : p.status === 'closed' ? 'Bidding on this package is closed.' : pastDue ? 'The bid due date has passed.' : 'This package is not open for bids.';
  const bidLines = new Map(lines.map((l) => [Number(l.item_id), l]));
  return {
    business, pkg: { title: p.title, trade: p.trade || '', description: p.description || '', how_to: p.how_to || '', terms: p.terms || '', due_text: etText(p.due_at), walk_text: etText(p.walk_at), status: p.status },
    job: { city: cityOf(job?.address || ''), type: job?.type || '' },
    items: items.map((i) => ({ ...i, line: bidLines.get(i.id) ? { included: !!Number(bidLines.get(i.id).included), price_cents: Number(bidLines.get(i.id).price_cents) } : null })),
    photos: photos.map((x) => ({ id: Number(x.id), caption: x.caption || '' })), documents: docs.map((x) => ({ id: Number(x.id), name: x.name, size_bytes: Number(x.size_bytes) || 0 })),
    invite: { status: inv.status, status_label: INVITE_LABELS[inv.status] || inv.status, decline_reason: inv.decline_reason || '' },
    bid: bid ? { base_bid_cents: Number(bid.base_bid_cents), lead_time_days: bid.lead_time_days == null ? null : Number(bid.lead_time_days), note: bid.note || '', status: bid.status, revision: Number(bid.revision) } : null,
    accepting, closed_reason: closedReason, decided,
  };
}

export async function touchInvite(inv) {
  await q("UPDATE field_scope_invites SET views=views+1, viewed_at=COALESCE(viewed_at, NOW(3)), status=IF(status='invited','viewed',status) WHERE id=? AND workspace_id=? AND project_id=?", [inv.id, inv.workspace_id, inv.project_id]);
}

async function openPackageFor(db, inv) {
  const p = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [inv.package_id, inv.workspace_id, inv.project_id]);
  if (!p) fail(404, 'Package not found');
  const fresh = await db.get('SELECT status, revoked_at FROM field_scope_invites WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [inv.id, inv.workspace_id, inv.project_id]);
  if (!fresh || fresh.revoked_at) fail(404, 'This link is not available.');
  if (['awarded', 'not_awarded'].includes(fresh.status)) fail(409, 'This package has been decided; no changes now.');
  if (p.status !== 'open') fail(409, p.status === 'awarded' ? 'This package has been awarded.' : 'Bidding on this package is closed.');
  if (p.due_at && new Date(p.due_at) < new Date()) fail(409, 'The bid due date has passed.');
  return { p, status: fresh.status };
}

// intent: will_bid | declined (reason optional)
export async function respond(inv, { intent, reason } = {}) {
  const want = String(intent || '');
  if (!['will_bid', 'declined'].includes(want)) fail(400, 'Say whether you will bid or decline');
  const why = str(reason, { max: 500, label: 'Reason' });
  return tx(async (db) => {
    const { p, status } = await openPackageFor(db, inv);
    if (status === 'bid_in') fail(409, 'You already sent a bid. Send a new bid to change it.');
    await db.run('UPDATE field_scope_invites SET status=?, decline_reason=?, responded_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [want, want === 'declined' ? why : '', inv.id, inv.workspace_id, inv.project_id]);
    const sub = await db.get('SELECT name, company FROM field_sub_directory WHERE id=? AND workspace_id=? AND project_id=?', [inv.sub_id, inv.workspace_id, inv.project_id]);
    await writeLog(db, pscope(inv), p.job_id, 'sub_bid', `${sub?.company || sub?.name || 'A sub'} ${want === 'declined' ? 'declined to bid' : 'will bid'} on package #${p.id} "${p.title}"`, { source: 'app' });
    return { status: want };
  });
}

// input: base_bid, lead_time_days, note, has_lines=1 and per item: inc_<id> (base, checkbox), alt_<id> (alternate offered) + altp_<id> (signed amount).
export async function submitBid(inv, input = {}) {
  const base = centsOf(input.base_bid);
  if (base == null || base <= 0) fail(400, 'Type your base bid as a dollar amount, like 12500 or 12,500.00');
  let lead = null;
  if (input.lead_time_days != null && String(input.lead_time_days).trim() !== '') {
    lead = Number(String(input.lead_time_days).trim());
    if (!Number.isInteger(lead) || lead < 0 || lead > 730) fail(400, 'Lead time is a whole number of days, 0 to 730');
  }
  const note = str(input.note, { max: 2000, label: 'Note' });
  return tx(async (db) => {
    const { p } = await openPackageFor(db, inv);
    const items = await db.all('SELECT id, kind, label FROM field_scope_items WHERE workspace_id=? AND project_id=? AND package_id=? ORDER BY position, id', [inv.workspace_id, inv.project_id, p.id]);
    const lines = items.map((it) => {
      if (it.kind === 'alternate') {
        const offered = flag(input[`alt_${it.id}`]);
        if (!offered) return { item_id: Number(it.id), included: 0, price_cents: 0 };
        const c = centsOf(input[`altp_${it.id}`], { signed: true });
        if (c == null) fail(400, `Type the add or deduct amount for the alternate "${it.label}" (for example 1500 or -300), or untick it`);
        return { item_id: Number(it.id), included: 1, price_cents: c };
      }
      return { item_id: Number(it.id), included: flag(input[`inc_${it.id}`]) ? 1 : 0, price_cents: 0 };
    });
    await db.run(`INSERT INTO field_scope_bids (workspace_id, project_id, package_id, invite_id, base_bid_cents, lead_time_days, note, status) VALUES (?,?,?,?,?,?,?, 'submitted')
      ON DUPLICATE KEY UPDATE base_bid_cents=VALUES(base_bid_cents), lead_time_days=VALUES(lead_time_days), note=VALUES(note), status='submitted', revision=revision+1, submitted_at=CURRENT_TIMESTAMP(3)`,
    [inv.workspace_id, inv.project_id, p.id, inv.id, base, lead, note]);
    const bid = await db.get('SELECT id, revision FROM field_scope_bids WHERE invite_id=? AND workspace_id=? AND project_id=?', [inv.id, inv.workspace_id, inv.project_id]);
    await db.run('DELETE FROM field_scope_bid_items WHERE bid_id=? AND workspace_id=? AND project_id=?', [bid.id, inv.workspace_id, inv.project_id]);
    for (const l of lines) await db.run('INSERT INTO field_scope_bid_items (workspace_id, project_id, bid_id, item_id, included, price_cents) VALUES (?,?,?,?,?,?)', [inv.workspace_id, inv.project_id, bid.id, l.item_id, l.included, l.price_cents]);
    await db.run("UPDATE field_scope_invites SET status='bid_in', responded_at=NOW(3), decline_reason='' WHERE id=? AND workspace_id=? AND project_id=?", [inv.id, inv.workspace_id, inv.project_id]);
    const sub = await db.get('SELECT name, company FROM field_sub_directory WHERE id=? AND workspace_id=? AND project_id=?', [inv.sub_id, inv.workspace_id, inv.project_id]);
    await writeLog(db, pscope(inv), p.job_id, 'sub_bid', `Bid ${Number(bid.revision) > 1 ? 'updated' : 'received'} from ${sub?.company || sub?.name || 'a sub'} on package #${p.id} "${p.title}"`, { source: 'app' });
    return { bid_id: Number(bid.id), revision: Number(bid.revision) };
  });
}

// Public downloads: only what the package lists, never anything else on the job.
export async function portalPhoto(inv, id) {
  const n = Number(id);
  if (!inv || !Number.isSafeInteger(n) || n <= 0) return null;
  const ok = await one("SELECT id FROM field_scope_files WHERE workspace_id=? AND project_id=? AND package_id=? AND kind='photo' AND ref_id=?", [inv.workspace_id, inv.project_id, inv.package_id, n]);
  if (!ok) return null;
  const t = await readThumb(pscope(inv), n).catch(() => null);
  if (!t) return null;
  const clean = stripMetadata(t.buffer); // a street address can ride in the EXIF
  return clean ? { ...t, buffer: clean } : null;
}
export async function portalDocument(inv, id) {
  const n = Number(id);
  if (!inv || !Number.isSafeInteger(n) || n <= 0) return null;
  const ok = await one("SELECT f.id FROM field_scope_files f JOIN field_scope_packages p ON p.id=f.package_id AND p.workspace_id=f.workspace_id AND p.project_id=f.project_id WHERE f.workspace_id=? AND f.project_id=? AND f.package_id=? AND f.kind='document' AND f.ref_id=?", [inv.workspace_id, inv.project_id, inv.package_id, n]);
  if (!ok) return null;
  const doc = await one('SELECT d.* FROM field_documents d JOIN field_scope_packages p ON p.job_id=d.job_id AND p.workspace_id=d.workspace_id AND p.project_id=d.project_id WHERE d.id=? AND d.workspace_id=? AND d.project_id=? AND p.id=? AND d.archived_at IS NULL', [n, inv.workspace_id, inv.project_id, inv.package_id]);
  if (!doc) return null;
  const bytes = await documentBytes(doc).catch(() => null);
  return bytes ? { doc, bytes } : null;
}

// ---------------------------------------------------------------- award (M7, M8)
// One click: the chosen bid becomes a draft work order on the job, assigned to a crew named for the sub (made if it does not exist, with
// the sub as a 'sub' member). The work order carries the scope and no price. Every other submitted bid becomes not_awarded.
// A sub whose insurance/W-9 badge is not OK needs override_compliance, and the Job Log says so.
export async function awardBid(scope, { package_id, bid_id, override_compliance = false } = {}) {
  return tx(async (db) => {
    const pkg = await db.get('SELECT * FROM field_scope_packages WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(package_id, 'Package'), scope.workspaceId, scope.projectId]);
    if (!pkg) fail(404, 'Package not found');
    await requireJobAccess(scope, pkg.job_id, 'Package not found');
    if (pkg.status === 'awarded') fail(409, 'This package is already awarded.');
    const bid = await db.get('SELECT * FROM field_scope_bids WHERE id=? AND package_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(bid_id, 'Bid'), pkg.id, scope.workspaceId, scope.projectId]);
    if (!bid) fail(404, 'Bid not found');
    const inv = await db.get('SELECT * FROM field_scope_invites WHERE id=? AND workspace_id=? AND project_id=?', [bid.invite_id, scope.workspaceId, scope.projectId]);
    const sub = inv ? await db.get('SELECT * FROM field_sub_directory WHERE id=? AND workspace_id=? AND project_id=?', [inv.sub_id, scope.workspaceId, scope.projectId]) : null;
    if (!inv || !sub) fail(404, 'Subcontractor not found');
    const comp = (await complianceMap(scope, [sub])).get(Number(sub.id));
    if (!comp.ok && !flag(override_compliance)) fail(409, `${sub.company || sub.name} is not cleared: ${comp.flags.map((f) => f.label).join('; ')}. Fix the vendor record, or award anyway with the override ticked.`);
    const job = await lockJob(db, scope, pkg.job_id);
    const items = await db.all('SELECT id, kind, label FROM field_scope_items WHERE workspace_id=? AND project_id=? AND package_id=? ORDER BY position, id', [scope.workspaceId, scope.projectId, pkg.id]);
    const lines = await db.all('SELECT item_id, included FROM field_scope_bid_items WHERE bid_id=? AND workspace_id=? AND project_id=?', [bid.id, scope.workspaceId, scope.projectId]);
    const inc = new Map(lines.map((l) => [Number(l.item_id), !!Number(l.included)]));
    const base = items.filter((i) => i.kind === 'base');
    const body = [pkg.description && `SCOPE\n${pkg.description}`, pkg.how_to && `HOW WE WANT IT DONE\n${pkg.how_to}`,
      `CHECKLIST\n${base.map((i) => `${inc.get(Number(i.id)) ? '[ ]' : '[NOT IN BID]'} ${i.label}`).join('\n')}`, pkg.terms && `TERMS\n${pkg.terms}`].filter(Boolean).join('\n\n');
    const instructions = body.length > 4900 ? `${body.slice(0, 4890)}\n...` : body;
    // The crew: one per sub company (name unique per project), the sub as a 'sub' member.
    const crewName = String(sub.company || sub.name).slice(0, 80);
    let crew = await db.get('SELECT id FROM field_crews WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, crewName]);
    if (!crew) {
      const c = await db.run('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, crewName]);
      crew = { id: c.insertId };
    }
    if (!(await db.get("SELECT id FROM field_crew_members WHERE workspace_id=? AND project_id=? AND crew_id=? AND kind='sub' AND name=?", [scope.workspaceId, scope.projectId, crew.id, String(sub.name).slice(0, 120)]))) {
      await db.run("INSERT INTO field_crew_members (workspace_id, project_id, crew_id, user_id, name, company, phone, kind) VALUES (?,?,?,NULL,?,?,?, 'sub')", [scope.workspaceId, scope.projectId, crew.id, String(sub.name).slice(0, 120), String(sub.company || '').slice(0, 120), String(sub.phone || '').slice(0, 40)]);
    }
    const wo = await insertWorkOrder(db, scope, job, { title: `${pkg.title} - ${crewName}`.slice(0, 160), instructions, crew_id: crew.id, status: 'draft' });
    await db.run("UPDATE field_scope_bids SET status='awarded' WHERE id=? AND workspace_id=? AND project_id=?", [bid.id, scope.workspaceId, scope.projectId]);
    await db.run("UPDATE field_scope_bids SET status='not_awarded' WHERE package_id=? AND id<>? AND status='submitted' AND workspace_id=? AND project_id=?", [pkg.id, bid.id, scope.workspaceId, scope.projectId]);
    await db.run("UPDATE field_scope_invites SET status='awarded' WHERE id=? AND workspace_id=? AND project_id=?", [inv.id, scope.workspaceId, scope.projectId]);
    await db.run("UPDATE field_scope_invites SET status='not_awarded' WHERE package_id=? AND id<>? AND status IN ('invited','viewed','will_bid','bid_in') AND workspace_id=? AND project_id=?", [pkg.id, inv.id, scope.workspaceId, scope.projectId]);
    await db.run("UPDATE field_scope_packages SET status='awarded', awarded_bid_id=?, work_order_id=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [bid.id, wo.id, pkg.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, job.id, 'sub_bid', `Package #${pkg.id} "${pkg.title}" awarded to ${sub.company || sub.name} (work order #${wo.id})${comp.ok ? '' : ' with the insurance/W-9 override'}`, { source: 'app' });
    return { package_id: Number(pkg.id), bid_id: Number(bid.id), work_order_id: Number(wo.id), crew_id: Number(crew.id), job_id: Number(job.id), override: !comp.ok };
  });
}
