// src/pm/portal.js — realty field RF3: the owner portal, /share/owner/<32 hex> (spec routes 19 and 20, Decision 4,
// "Owner portal scope"). One live link per owner contact per project, kind 'owner' in pm_portal_links (migration 220);
// a new link turns the old one off; a revoked token is a 404 (src/routes/pm-share.js). The page shows what the owner
// is meant to have:
//   properties    the properties where pm_ownerships names the contact with no end date (archived ones left out):
//                 name, address, units, open requests, the "Report a problem" link (route 21 with the property carried)
//   work orders   on the jobs of those properties: title, status, unit, priority, schedule, crew name and the owner's own
//                 not-to-exceed price; never the instructions (a tenant's availability, pets and entry note live there)
//   photos        photos of those jobs already in a live share link (src/field/portal.js sharedPhotoIds), thumbs only
//   approvals     this owner's rows: pending ones to approve or decline, decided ones with the answer
//   documents     each property's management agreement and the customer-access documents on the property's jobs, only
//                 while the login that made the link holds documents.view (the customer portal's rule)
// Never a tenant's name, email or phone, another owner's share, notes, costs, A/P or the Job Log. Making or turning
// off a link needs properties.edit and money.view (src/tools/field-pm.js): prices and approvals are listed.
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { businessTime, writeLog } from '../field/store.js';
import { can } from '../field/team.js';
import { sharedPhotoIds } from '../field/portal.js';
import { readThumb } from '../field/photos.js';
import { documentBytes } from '../field/documents.js';
import { brandOf } from '../field/share-pages.js';
import { WO_STATUS_LABELS } from '../field/work-orders.js';
import { requirePropertyAccess, visiblePropertyIds } from './access.js';
import { readSettings, STATUS_LABELS as REQUEST_LABELS } from './requests.js';
import { APPROVAL_LABELS } from './approvals.js';
import { SINGLE_UNIT } from './properties.js';

const TOKEN = /^[a-f0-9]{32}$/;
const LOG = 'maintenance';
export const ownerPath = (token) => `/share/owner/${token}`;
export const newToken = newHexToken;
const day = (v) => (v ? businessTime(v).slice(0, 10) : null);

// The scheduling form uses Eastern time. Draft work can still change before dispatch.
export function visitWindow(order) {
  if (!order.scheduled_start || !['dispatched', 'viewed', 'accepted', 'in_progress'].includes(order.status)) return null;
  const start = businessTime(order.scheduled_start);
  const end = order.scheduled_end && businessTime(order.scheduled_end);
  if (!end) return `${start} ET`;
  return `${start}–${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end} ET`;
}
const OPEN = ['new', 'triaged', 'scheduled', 'waiting_owner'];

// ---------- staff: make and turn off ----------
// The link is per contact and shows every property the contact owns, plus their approvals on any property, so a login
// limited to listed properties (properties.assigned_only) may make or read it only when every one of those properties
// is listed on its role (RF3 review). null visible ids = unrestricted.
const portalPropertiesSql = `SELECT o.property_id FROM pm_ownerships o WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.to_on IS NULL
  UNION SELECT a.property_id FROM pm_owner_approvals a WHERE a.workspace_id=? AND a.project_id=? AND a.owner_contact_id=?`;
async function seesWholePortal(scope, contactId, visible) {
  if (!visible) return true;
  const rows = await q(portalPropertiesSql, [scope.workspaceId, scope.projectId, contactId, scope.workspaceId, scope.projectId, contactId]);
  return rows.every((r) => visible.has(Number(r.property_id)));
}
// The property (access checked) and the contact; live = the contact must hold a live share of the property.
async function ownerOf(db, scope, propertyId, contactId, { live = true } = {}) {
  const pid = idOf(propertyId, 'Property'); const cid = idOf(contactId, 'Contact');
  await requirePropertyAccess(scope, pid);
  const p = await db.get('SELECT id, name, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL', [cid, scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  if (live) {
    if (p.archived_at) fail(409, 'This property is archived. Restore it first.');
    const o = await db.get('SELECT id FROM pm_ownerships WHERE property_id=? AND contact_id=? AND to_on IS NULL', [p.id, c.id]);
    if (!o) fail(404, 'This contact is not a live owner of the property');
    if (!(await seesWholePortal(scope, Number(c.id), await visiblePropertyIds(scope)))) fail(403, 'This owner also owns a property your role cannot see, so their portal link is made by someone who can see all of them');
  }
  return { property: p, contact: { id: Number(c.id), name: c.name } };
}
// The live owner links of a property's live contact owners (staff view: the property page). A restricted login gets
// only the links whose whole portal it may see.
export async function ownerLinksFor(scope, propertyId) {
  const rows = await q(`SELECT l.id, l.contact_id, l.token_hint, l.created_at, l.views, l.last_viewed_at, c.name FROM pm_portal_links l JOIN crm_contacts c ON c.id=l.contact_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.kind='owner' AND l.revoked_at IS NULL
      AND l.contact_id IN (SELECT o.contact_id FROM pm_ownerships o WHERE o.property_id=? AND o.contact_id<>0 AND o.to_on IS NULL) ORDER BY c.name, l.id`, [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const visible = await visiblePropertyIds(scope);
  const shown = [];
  for (const l of rows) if (await seesWholePortal(scope, Number(l.contact_id), visible)) shown.push(l);
  return shown.map((l) => ({ id: Number(l.id), contact_id: Number(l.contact_id), name: l.name, token_hint: l.token_hint || '', path: null, created_at: l.created_at, views: Number(l.views || 0), last_viewed_at: l.last_viewed_at || null }));
}
export async function createOwnerLink(scope, input = {}) {
  return tx(async (db) => {
    const { property, contact } = await ownerOf(db, scope, input.property_id, input.contact_id);
    await db.run("UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND kind='owner' AND contact_id=? AND revoked_at IS NULL", [scope.workspaceId, scope.projectId, contact.id]);
    const token = newToken();
    await db.run("INSERT INTO pm_portal_links (workspace_id, project_id, kind, contact_id, token_hash, token_hint, created_by) VALUES (?,?,'owner',?,?,?,?)", [scope.workspaceId, scope.projectId, contact.id, hashToken(token), tokenHint(token), scope.userId ?? null]);
    await writeLog(db, scope, null, LOG, `Owner portal link made for ${contact.name} from "${property.name}" (any earlier link turned off)`);
    await activity(db, scope, 'pm.owner_portal.created', contact.id, contact.name);
    return { contact_id: contact.id, token, path: ownerPath(token) };
  });
}
export async function revokeOwnerLink(scope, input = {}) {
  return tx(async (db) => {
    const { contact } = await ownerOf(db, scope, input.property_id, input.contact_id, { live: false });
    const r = await db.run("UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND kind='owner' AND contact_id=? AND revoked_at IS NULL", [scope.workspaceId, scope.projectId, contact.id]);
    if (!r.affectedRows) fail(404, 'This owner has no live portal link');
    await writeLog(db, scope, null, LOG, `Owner portal link of ${contact.name} turned off`);
    await activity(db, scope, 'pm.owner_portal.revoked', contact.id, contact.name);
    return { contact_id: contact.id, revoked: true };
  });
}

// ---------- public: the link and what it shows ----------
export async function readOwnerLink(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = await one(`SELECT l.*, c.name AS owner_name FROM pm_portal_links l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND c.archived_at IS NULL AND c.deleted_at IS NULL
    WHERE l.token_hash=? AND l.kind='owner' AND l.revoked_at IS NULL`, [hashToken(t)]);
  return row ? { ...row, token: t } : null; // the visitor's own token: the page builds its /share/owner/<token>/... addresses from it
}
export async function bumpOwnerViews(link) { await q('UPDATE pm_portal_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=?', [link.id]); }
const ownedSql = (alias) => `SELECT o.property_id FROM pm_ownerships o WHERE o.contact_id=? AND o.to_on IS NULL
    AND o.workspace_id=${alias}.workspace_id AND o.project_id=${alias}.project_id`;
async function ownedProperties(link) {
  return q(`SELECT p.*, (SELECT COUNT(*) FROM pm_units u WHERE u.property_id=p.id) AS units,
      (SELECT COUNT(*) FROM pm_requests r WHERE r.project_id=p.project_id AND r.property_id=p.id AND r.status IN (${OPEN.map(() => '?').join(',')})) AS open_requests
    FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL AND p.id IN (${ownedSql('p')}) ORDER BY p.name, p.id`, [...OPEN, link.workspace_id, link.project_id, link.contact_id]);
}
const photoScope = (link, jobId) => ({ workspace_id: link.workspace_id, project_id: link.project_id, job_id: Number(jobId) });
async function makerSeesDocuments(link) {
  if (link.created_by == null) return false;
  return can({ workspaceId: link.workspace_id, projectId: link.project_id, userId: Number(link.created_by) }, 'documents.view');
}
// Classification and expiry are staff-only. Use the type for filtering, never as public metadata.
export function portalDocument(d, base) {
  return { id: Number(d.id), name: d.name, size_bytes: Number(d.size_bytes), url: `${base}/doc/${d.id}` };
}
// The management agreements of the owned properties plus the customer-access documents on their jobs; null = the section
// is omitted (the login that made the link does not hold documents.view). Never an owner-only (workspace owner) document.
export async function ownerDocuments(link, props) {
  if (!(await makerSeesDocuments(link))) return null;
  const ids = props.map((p) => Number(p.id));
  if (!ids.length) return [];
  const mgmt = props.map((p) => Number(p.mgmt_document_id || 0)).filter(Boolean);
  return q(`SELECT d.id, d.name, d.mime, d.size_bytes FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.access<>'owner'
    AND (d.doc_type IS NULL OR d.doc_type NOT IN ('lease','addendum','renters_insurance'))
    AND NOT EXISTS (SELECT 1 FROM pm_leases l WHERE l.workspace_id=d.workspace_id AND l.project_id=d.project_id AND l.document_id=d.id)
    AND (${mgmt.length ? 'd.id IN (?) OR ' : ''}(d.access='customer' AND d.job_id IN (SELECT j.id FROM field_jobs j WHERE j.workspace_id=d.workspace_id AND j.project_id=? AND j.property_id IN (?) AND j.deleted_at IS NULL))) ORDER BY d.id`,
  [link.workspace_id, link.project_id, ...(mgmt.length ? [mgmt] : []), link.project_id, ids]);
}
// The public view model. Every field here is safe for the owner (see the header).
export async function ownerView(link, { flash = '', error = '' } = {}) {
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
  const [brand, props, settings] = await Promise.all([brandOf(link.workspace_id), ownedProperties(link), readSettings(scope)]);
  const ids = props.map((p) => Number(p.id));
  const base = ownerPath(link.token);
  const intake = settings.intake && settings.intake.active ? settings.intake : null;
  const nameOf = new Map(props.map((p) => [Number(p.id), p.name]));
  // A property may have many reporters. Show only this contact's status, and never access or pet notes.
  const requests = ids.length ? await q(`SELECT r.id, r.property_id, r.status, r.created_at, r.work_order_id
    FROM pm_requests r WHERE r.workspace_id=? AND r.project_id=? AND r.contact_id=? AND r.lease_id=0 AND r.property_id IN (?)
    ORDER BY r.status IN (?) DESC, r.id DESC LIMIT 50`, [link.workspace_id, link.project_id, link.contact_id, ids, OPEN]) : [];
  const wos = ids.length ? await q(`SELECT wo.id, wo.title, wo.status, wo.priority, wo.scheduled_start, wo.scheduled_end, wo.nte_cents, wo.approval, wo.job_id, j.property_id, u.label AS unit_label, c.name AS crew_name
    FROM field_work_orders wo JOIN field_jobs j ON j.id=wo.job_id AND j.workspace_id=wo.workspace_id AND j.project_id=wo.project_id
    LEFT JOIN pm_units u ON u.id=wo.unit_id AND u.property_id=j.property_id AND u.workspace_id=wo.workspace_id AND u.project_id=wo.project_id
    LEFT JOIN field_crews c ON c.id=wo.crew_id AND c.workspace_id=wo.workspace_id AND c.project_id=wo.project_id
    WHERE wo.workspace_id=? AND wo.project_id=? AND j.property_id IN (?) AND j.deleted_at IS NULL ORDER BY wo.id DESC LIMIT 200`, [link.workspace_id, link.project_id, ids]) : [];
  const photosByJob = new Map();
  for (const jid of [...new Set(wos.map((w) => Number(w.job_id)))]) photosByJob.set(jid, await sharedPhotoIds(photoScope(link, jid)));
  const approvals = await q(`SELECT a.*, wo.title AS wo_title, p.name AS property_name FROM pm_owner_approvals a JOIN field_work_orders wo ON wo.id=a.work_order_id AND wo.workspace_id=a.workspace_id AND wo.project_id=a.project_id
    JOIN pm_properties p ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.owner_contact_id=? ORDER BY a.status='pending' DESC, a.id DESC LIMIT 200`, [link.workspace_id, link.project_id, link.contact_id]);
  const documents = await ownerDocuments(link, props);
  return {
    title: 'Your properties', brand, token: link.token, owner_name: link.owner_name, flash, error,
    properties: props.map((p) => ({
      id: Number(p.id), name: p.name, address: [p.address_line1, p.city, p.state, p.postal].filter(Boolean).join(', '), units: Number(p.units), open_requests: Number(p.open_requests),
      report_url: intake ? `${config.appUrl}${intake.path}?owner=${link.token}&property=${p.id}` : null,
    })),
    requests: requests.map((r) => ({
      id: Number(r.id), property_name: nameOf.get(Number(r.property_id)), reported: day(r.created_at),
      status: r.status, status_label: REQUEST_LABELS[r.status] || r.status,
      work_order_id: wos.find((w) => Number(w.id) === Number(r.work_order_id) && Number(w.property_id) === Number(r.property_id))?.id ?? null,
    })),
    work_orders: wos.map((w) => ({
      id: Number(w.id), title: w.title, status: w.status, status_label: WO_STATUS_LABELS[w.status] || w.status, priority: w.priority, property_name: nameOf.get(Number(w.property_id)) || '',
      unit_label: w.unit_label && w.unit_label !== SINGLE_UNIT ? w.unit_label : '', scheduled: day(w.scheduled_start), visit: visitWindow(w), crew_name: w.crew_name || '',
      nte_cents: w.nte_cents == null ? null : Number(w.nte_cents), approval: w.approval,
      photos: (photosByJob.get(Number(w.job_id)) || []).map((id) => ({ id, thumb_url: `${base}/thumb/${id}` })),
    })),
    approvals: approvals.map((a) => ({
      id: Number(a.id), work_order_id: Number(a.work_order_id), wo_title: nameOf.has(Number(a.property_id)) ? a.wo_title : 'Previous work order',
      property_name: nameOf.get(Number(a.property_id)) || 'Former property', amount_cents: Number(a.amount_cents),
      status: a.status, status_label: APPROVAL_LABELS[a.status] || a.status, asked: day(a.created_at), decided: day(a.decided_at), decided_note: a.decided_note || '', post_url: a.status === 'pending' && nameOf.has(Number(a.property_id)) ? `${base}/approval/${a.id}` : null,
    })),
    ...(documents ? { documents: documents.map((d) => portalDocument(d, base)) } : {}),
  };
}
// A thumb only of a photo on a job of an owned, live property, and only when that photo sits in a live share link.
export async function ownerThumb(link, id) {
  const n = Number(id);
  if (!link || !Number.isSafeInteger(n) || n <= 0) return null;
  const row = await one(`SELECT p.job_id FROM field_photos p JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id JOIN pm_properties pp ON pp.id=j.property_id AND pp.workspace_id=j.workspace_id AND pp.project_id=j.project_id AND pp.archived_at IS NULL
    WHERE p.id=? AND p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND j.deleted_at IS NULL AND pp.id IN (${ownedSql('pp')})`, [n, link.workspace_id, link.project_id, link.contact_id]);
  if (!row || !(await sharedPhotoIds(photoScope(link, row.job_id))).includes(n)) return null;
  return readThumb({ workspaceId: link.workspace_id, projectId: link.project_id }, n).catch(() => null);
}
// A download serves only a document the portal page lists (same rule as ownerDocuments).
export async function ownerDocument(link, id) {
  const n = Number(id);
  if (!link || !Number.isSafeInteger(n) || n <= 0) return null;
  const listed = await ownerDocuments(link, await ownedProperties(link));
  if (!listed || !listed.some((d) => Number(d.id) === n)) return null;
  const doc = await one("SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND access<>'owner' AND (doc_type IS NULL OR doc_type NOT IN ('lease','addendum','renters_insurance'))", [n, link.workspace_id, link.project_id]);
  if (!doc) return null;
  const bytes = await documentBytes(doc).catch(() => null);
  return bytes ? { doc, bytes } : null;
}
