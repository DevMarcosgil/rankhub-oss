// src/pm/tenant-portal.js — realty field RF5: the tenant portal, /share/tenant/<32 hex> (spec routes 17 and 18, Decision 4,
// "Tenant portal scope"). One live link per lease, kind 'tenant' in pm_portal_links (migration 220, RF3's table and token
// shape); a new link turns the old one off; ending the lease turns it off too (src/pm/leases.js endLease; a renewal moves
// it to the new lease); a revoked token, or a lease that is not live (a draft or ended), is a 404 (src/routes/pm-share.js).
// The page shows the tenant's own:
//   lease        unit, property and address, dates, the rent in force today, the deposit, the due day, the status
//   invoices     the lease's posted charges whose CRM invoice is issued or partly paid, each linking to its public /d/<token>
//                page, and their open total (no online payment: the Skip list)
//   requests     pm_requests with this lease_id: the tenant's own words and the status, never the work order, crew or price
//   documents    customer-access documents on the unit's jobs made from the lease start through its last day (the
//                earliest of move-out, end and ended; an earlier or later tenancy's report stays off), never a document
//                another lease on the unit points at (bar this lease's own renewal offer), plus the lease's own
//                document, only while the login that made the link holds documents.view (the owner portal's rule)
//   Report a problem   route 21 with ?tenant=<token> (src/pm/requests.js files the request on this lease)
//   inspections  this lease's move-in and move-out (pm_inspections.lease_id): items to fill and time-stamped photos while
//                scheduled (route 18); never staff notes
//   renewal      a draft lease that renews this one, with a customer-access offer document not yet signed: the document
//                and a Sign button that opens a one-time signing link (src/field/doc-signing.js) for the first tenant
// Never another lease, the owners, vendors, costs, notes, the Job Log or the approval limit. Making or turning off a link
// needs leases.edit (src/tools/field-pm-leases.js). Every write logs on the Job Log and in crm_activity. Nothing is sent.
import { q, one } from '../db.js';
import { applyFolderRules } from './lease-folder-access.js';
import { config } from '../config.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { writeLog, businessDay, fmtDate, setChecklistItemDone } from '../field/store.js';
import * as extras from '../field/checklists-extra.js';
import { can } from '../field/team.js';
import { readThumb } from '../field/photos.js';
import { documentBytes } from '../field/documents.js';
import { newToken as signingToken, tokenKey } from '../field/doc-signing.js';
import { brandOf } from '../field/share-pages.js';
import { requirePropertyAccess } from './access.js';
import { readSettings, STATUS_LABELS as REQUEST_LABELS } from './requests.js';
import { KIND_LABELS as INSPECTION_LABELS } from './inspections.js';
import { LEASE_LABELS, LIVE_LEASE, LOG, rentInForce, tenantsOf, addDays } from './leases.js';
import { SINGLE_UNIT } from './properties.js';
import { newToken, portalDocument, visitWindow } from './portal.js';
import { hashToken, tokenHint } from '../util/token-hash.js';
import { mintLink } from '../crm/public-links.js';

const TOKEN = /^[a-f0-9]{32}$/;
const SELF_KINDS = ['move_in', 'move_out'];
const PHOTOS_PER_DAY = 50;
const reader = { all: q, get: one };
export const tenantPath = (token) => `/share/tenant/${token}`;
const sys = (link) => ({ workspaceId: link.workspace_id, projectId: link.project_id, userId: null });
const short = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// ---------- staff: make and turn off ----------
async function leaseFor(db, scope, leaseId) {
  // Serialize issuance and revocation with lease endings, renewals and tenant changes.
  const l = await db.get('SELECT id, status, property_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(leaseId, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Lease not found');
  await requirePropertyAccess(scope, l.property_id, 'Lease not found');
  return l;
}
export async function createTenantLink(scope, input = {}) {
  return tx(async (db) => {
    const l = await leaseFor(db, scope, input.lease_id);
    if (!LIVE_LEASE.includes(l.status)) fail(409, 'A tenant portal link is made for an active lease (or one with notice given).');
    await db.run("UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND kind='tenant' AND lease_id=? AND revoked_at IS NULL", [scope.workspaceId, scope.projectId, l.id]);
    const token = newToken();
    await db.run("INSERT INTO pm_portal_links (workspace_id, project_id, kind, lease_id, token_hash, token_hint, created_by) VALUES (?,?,'tenant',?,?,?,?)", [scope.workspaceId, scope.projectId, l.id, hashToken(token), tokenHint(token), scope.userId ?? null]);
    await writeLog(db, scope, null, LOG, `Tenant portal link made for lease #${l.id} (any earlier link turned off; not sent)`);
    await activity(db, scope, 'pm.tenant_portal.created', l.id, `lease ${l.id}`);
    return { lease_id: Number(l.id), token, path: tenantPath(token) };
  });
}
export async function revokeTenantLink(scope, input = {}) {
  return tx(async (db) => {
    const l = await leaseFor(db, scope, input.lease_id);
    const r = await db.run("UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND kind='tenant' AND lease_id=? AND revoked_at IS NULL", [scope.workspaceId, scope.projectId, l.id]);
    if (!r.affectedRows) fail(404, 'This lease has no live portal link');
    await writeLog(db, scope, null, LOG, `Tenant portal link of lease #${l.id} turned off`);
    await activity(db, scope, 'pm.tenant_portal.revoked', l.id, `lease ${l.id}`);
    return { lease_id: Number(l.id), revoked: true };
  });
}
export async function tenantLinkFor(scope, leaseId) {
  const l = await one("SELECT token_hint, created_at, views, last_viewed_at FROM pm_portal_links WHERE workspace_id=? AND project_id=? AND kind='tenant' AND lease_id=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1",
    [scope.workspaceId, scope.projectId, Number(leaseId)]);
  return l ? { token_hint: l.token_hint || '', path: null, created_at: l.created_at, views: Number(l.views || 0), last_viewed_at: l.last_viewed_at || null } : null;
}

// ---------- public: the link and what it shows ----------
export async function readTenantLink(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = await one(`SELECT k.* FROM pm_portal_links k JOIN pm_leases l ON l.id=k.lease_id AND l.workspace_id=k.workspace_id AND l.project_id=k.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.archived_at IS NULL
    WHERE k.token_hash=? AND k.kind='tenant' AND k.revoked_at IS NULL AND l.status IN (?)`, [hashToken(t), LIVE_LEASE]);
  return row ? { ...row, token: t } : null; // the visitor's own token (see readOwnerLink)
}
// The tenant opens an invoice listed on the portal: a link for the visit is made server-side (hashed at rest) and the
// route redirects to it. Only the invoices the page lists qualify.
export async function tenantOpenInvoice(link, docId) {
  const id = Number(docId);
  if (!link || !Number.isSafeInteger(id) || id <= 0) return null;
  const listed = (await leaseInvoices(link)).some((d) => Number(d.id) === id);
  return listed ? `/d/${await mintLink({ workspaceId: link.workspace_id, projectId: link.project_id, userId: null }, 'document', id, { source: 'portal' })}` : null;
}
export async function bumpTenantViews(link) { await q('UPDATE pm_portal_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=?', [link.id]); }
const leaseOf = (link) => one(`SELECT l.*, u.label AS unit_label, p.name AS property_name, p.address_line1, p.city, p.state, p.postal FROM pm_leases l
  JOIN pm_units u ON u.id=l.unit_id AND u.property_id=l.property_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
  JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id WHERE l.id=? AND l.workspace_id=? AND l.project_id=?`, [link.lease_id, link.workspace_id, link.project_id]);
const leaseInvoices = (link, settled = false) => q(`SELECT DISTINCT d.id, d.number, d.due_date, d.total_cents, d.paid_cents, d.credited_cents, d.status
  FROM pm_charges c JOIN crm_documents d ON d.id=c.document_id AND d.workspace_id=c.workspace_id AND d.project_id=c.project_id
  WHERE c.lease_id=? AND c.workspace_id=? AND c.project_id=? AND c.status='posted' AND d.kind='invoice' AND
    ${settled ? "d.status='paid' ORDER BY d.due_date DESC, d.id DESC LIMIT 12" : "d.status IN ('issued','partial') ORDER BY d.due_date, d.id"}`,
[link.lease_id, link.workspace_id, link.project_id]);
async function makerSeesDocuments(link) {
  if (link.created_by == null) return false;
  return can({ workspaceId: link.workspace_id, projectId: link.project_id, userId: Number(link.created_by) }, 'documents.view');
}
// null = the section is omitted (the login that made the link does not hold documents.view).
async function tenantDocuments(link, lease) {
  return applyFolderRules(link, lease, await eligibleTenantDocuments(link, lease));
}
export async function eligibleTenantDocuments(link, lease, db = { all: q }, lock = '') {
  if (!(await makerSeesDocuments(link))) return null;
  const own = Number(lease.document_id || 0);
  const last = [lease.move_out_on, lease.end_on, lease.ended_at].map(fmtDate).filter(Boolean).sort()[0] || null;
  return db.all(`SELECT d.id, d.name, d.size_bytes, d.sha256, d.doc_type, d.job_id, d.expires_on,
    EXISTS (SELECT 1 FROM pm_leases other WHERE other.workspace_id=d.workspace_id AND other.project_id=d.project_id AND other.id<>? AND other.document_id=d.id) AS excluded
    FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.access='customer'
    AND (d.doc_type IS NULL OR d.doc_type IN ('lease','addendum','renters_insurance','warranty','other'))
    AND NOT EXISTS (SELECT 1 FROM books_vendors v WHERE v.workspace_id=d.workspace_id AND v.project_id=d.project_id AND v.w9_document_id=d.id)
    AND NOT EXISTS (SELECT 1 FROM pm_properties p WHERE p.workspace_id=d.workspace_id AND p.project_id=d.project_id AND p.mgmt_document_id=d.id)
    AND (${own ? 'd.id=? OR ' : ''}(d.job_id IN (SELECT j.id FROM field_jobs j WHERE j.workspace_id=d.workspace_id AND j.project_id=? AND j.unit_id=? AND j.deleted_at IS NULL) AND d.created_at >= ?${last ? ' AND d.created_at < ?' : ''}
      AND d.id NOT IN (SELECT o.document_id FROM pm_leases o WHERE o.workspace_id=? AND o.project_id=? AND o.unit_id=? AND o.id<>? AND o.renewal_of_id<>? AND o.document_id IS NOT NULL))) ORDER BY d.id${lock}`,
  [lease.id, link.workspace_id, link.project_id, ...(own ? [own] : []), link.project_id, lease.unit_id, `${fmtDate(lease.start_on)} 00:00:00`, ...(last ? [`${addDays(last, 1)} 00:00:00`] : []),
    link.workspace_id, link.project_id, lease.unit_id, lease.id, lease.id]);
}
// A draft lease renewing this one, with a customer-access offer document nobody has signed yet.
const pendingRenewal = (link) => one(`SELECT l.id, l.start_on, l.end_on, l.rent_cents, l.document_id FROM pm_leases l
  JOIN field_documents d ON d.id=l.document_id AND d.archived_at IS NULL AND d.access='customer' AND d.workspace_id=l.workspace_id AND d.project_id=l.project_id
  WHERE (d.doc_type IS NULL OR d.doc_type IN ('lease','addendum','other'))
    AND NOT EXISTS (SELECT 1 FROM books_vendors v WHERE v.workspace_id=d.workspace_id AND v.project_id=d.project_id AND v.w9_document_id=d.id)
    AND NOT EXISTS (SELECT 1 FROM pm_properties p WHERE p.workspace_id=d.workspace_id AND p.project_id=d.project_id AND p.mgmt_document_id=d.id)
    AND NOT EXISTS (SELECT 1 FROM pm_lease_document_rules f WHERE f.workspace_id=l.workspace_id AND f.project_id=l.project_id AND f.lease_id=l.renewal_of_id AND f.document_id=d.id)
    AND l.renewal_of_id=? AND l.workspace_id=? AND l.project_id=? AND l.status='draft'
    AND NOT EXISTS (SELECT 1 FROM field_signatures s WHERE s.document_id=l.document_id AND s.kind='document' AND s.workspace_id=l.workspace_id) ORDER BY l.id DESC LIMIT 1`,
[link.lease_id, link.workspace_id, link.project_id]);
// The displayed checklist and every answer, upload and thumbnail share a visibility rule.
async function visibleInspectionItems(link, n) {
  const items = await q(`SELECT i.id, i.position, i.text, i.kind, i.done, i.value, i.required_photo_stage, i.options, i.\`condition\`
    FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.id=? AND c.job_id=? ORDER BY i.position, i.id`,
  [link.workspace_id, link.project_id, n.checklist_id, n.job_id]);
  return extras.visibleItems(extras.applyConditions(items));
}
async function selfInspections(link) {
  const rows = await q('SELECT id, kind, performed_on, status, checklist_id, job_id FROM pm_inspections WHERE lease_id=? AND workspace_id=? AND project_id=? AND kind IN (?) ORDER BY performed_on, id',
    [link.lease_id, link.workspace_id, link.project_id, SELF_KINDS]);
  const out = [];
  for (const n of rows) {
    const items = await visibleInspectionItems(link, n);
    const ids = items.map((i) => Number(i.id));
    const pics = ids.length ? await q('SELECT id, checklist_item_id FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND checklist_item_id IN (?) ORDER BY taken_at, id', [link.workspace_id, link.project_id, n.job_id, ids]) : [];
    out.push({
      id: Number(n.id), kind: n.kind, kind_label: INSPECTION_LABELS[n.kind] || n.kind, performed_on: fmtDate(n.performed_on), open: n.status === 'scheduled',
      items: items.map((i) => ({
        id: Number(i.id), position: Number(i.position), text: i.text, kind: i.kind || 'check', done: Number(i.done) === 1, value: i.value ?? null, options: i.options || null,
        required_photo_stage: i.required_photo_stage || null,
        photos: pics.filter((p) => Number(p.checklist_item_id) === Number(i.id)).map((p) => ({ id: Number(p.id), thumb_url: `${tenantPath(link.token)}/thumb/${p.id}` })),
      })),
    });
  }
  return out;
}
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);
export async function tenantView(link, { flash = '', error = '', today = businessDay().date } = {}) {
  const scope = sys(link);
  const lease = await leaseOf(link);
  const [brand, settings, steps, tenants, invoices, settled, requests, inspections, renewal] = await Promise.all([
    brandOf(link.workspace_id), readSettings(scope), q('SELECT effective_on, rent_cents FROM pm_rent_steps WHERE lease_id=? AND workspace_id=? AND project_id=?', [lease.id, link.workspace_id, link.project_id]), tenantsOf(reader, lease.id),
    leaseInvoices(link), leaseInvoices(link, true),
    q(`SELECT r.id, r.description, r.status, r.created_at, wo.status AS visit_status, wo.scheduled_start, wo.scheduled_end
      FROM pm_requests r LEFT JOIN field_work_orders wo ON wo.id=r.work_order_id AND wo.workspace_id=r.workspace_id
      AND wo.project_id=r.project_id AND wo.job_id=r.job_id AND wo.unit_id=r.unit_id
      WHERE r.lease_id=? AND r.workspace_id=? AND r.project_id=? AND r.property_id=? AND r.unit_id=?
      ORDER BY r.status IN ('new','triaged','scheduled','waiting_owner') DESC, r.id DESC LIMIT 50`,
    [lease.id, link.workspace_id, link.project_id, lease.property_id, lease.unit_id]),
    selfInspections(link), pendingRenewal(link),
  ]);
  const documents = await tenantDocuments(link, lease);
  const base = tenantPath(link.token);
  const intake = settings.intake && settings.intake.active ? settings.intake : null;
  const amounts = (d) => ({
    number: d.number, due_date: fmtDate(d.due_date), total_cents: Number(d.total_cents),
    paid_cents: Number(d.paid_cents), credited_cents: Number(d.credited_cents),
  });
  const totals = { overdue: 0n, today: 0n, upcoming: 0n, undated: 0n };
  const open = invoices.map((d) => {
    const values = amounts(d);
    const timing = !values.due_date ? 'undated' : values.due_date < today ? 'overdue' : values.due_date === today ? 'today' : 'upcoming';
    const owed = big(d.total_cents) - big(d.paid_cents) - big(d.credited_cents);
    const balance = owed > 0n ? owed : 0n;
    totals[timing] += balance;
    return { ...values, id: Number(d.id), timing, balance_cents: Number(balance), status: d.status, url: `${base}/open/${d.id}` };
  });
  return {
    title: 'Your home', brand, token: link.token, flash, error,
    tenant_names: tenants.map((x) => x.name).join(', '),
    lease: {
      id: Number(lease.id), unit_label: lease.unit_label !== SINGLE_UNIT ? lease.unit_label : '', property_name: lease.property_name,
      address: [lease.address_line1, lease.city, lease.state, lease.postal].filter(Boolean).join(', '), start_on: fmtDate(lease.start_on), end_on: fmtDate(lease.end_on),
      rent_cents: Number(rentInForce(lease, steps, today)), deposit_cents: Number(lease.deposit_cents), due_day: Number(lease.due_day), status: lease.status, status_label: LEASE_LABELS[lease.status] || lease.status,
    },
    as_of: today, balance_cents: Number(totals.overdue + totals.today + totals.upcoming + totals.undated),
    past_due_cents: Number(totals.overdue), due_today_cents: Number(totals.today), upcoming_cents: Number(totals.upcoming), undated_cents: Number(totals.undated),
    invoices: open, settled: settled.map(amounts),
    requests: requests.map((r) => ({
      id: Number(r.id), description: short(r.description), status: r.status, status_label: REQUEST_LABELS[r.status] || r.status,
      reported: businessDay(new Date(r.created_at)).date,
      visit: r.status === 'scheduled' ? visitWindow({ ...r, status: r.visit_status }) : null,
    })),
    report_url: intake ? `${config.appUrl}${intake.path}?tenant=${link.token}` : null,
    inspections,
    renewal: renewal ? { lease_id: Number(renewal.id), start_on: fmtDate(renewal.start_on), end_on: fmtDate(renewal.end_on), rent_cents: Number(renewal.rent_cents), document_url: `${base}/doc/${renewal.document_id}`, sign_url: `${base}/renewal/sign` } : null,
    ...(documents ? { documents: documents.map((d) => d.folders ? { ...portalDocument(d, base), folders: d.folders } : portalDocument(d, base)) } : {}),
  };
}
// A download serves only a document the page lists, or the pending renewal offer.
export async function tenantDocument(link, id) {
  const n = Number(id);
  if (!link || !Number.isSafeInteger(n) || n <= 0) return null;
  const lease = await leaseOf(link);
  const listed = (await tenantDocuments(link, lease)) || [];
  const renewal = await pendingRenewal(link);
  if (!listed.some((d) => Number(d.id) === n) && !(renewal && Number(renewal.document_id) === n)) return null;
  const doc = await one("SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND access='customer' AND archived_at IS NULL AND (doc_type IS NULL OR doc_type<>'owner_insurance')", [n, link.workspace_id, link.project_id]);
  if (!doc) return null;
  const bytes = await documentBytes(doc).catch(() => null);
  return bytes ? { doc, bytes } : null;
}
// A thumb only of a photo filed to an item of this lease's own move-in or move-out.
export async function tenantThumb(link, id) {
  const n = Number(id);
  if (!link || !Number.isSafeInteger(n) || n <= 0) return null;
  const row = await one(`SELECT n.job_id, n.checklist_id, f.checklist_item_id FROM field_photos f JOIN field_checklist_items i ON i.id=f.checklist_item_id
    JOIN pm_inspections n ON n.checklist_id=i.checklist_id AND n.job_id=f.job_id AND n.workspace_id=f.workspace_id AND n.project_id=f.project_id
    WHERE f.id=? AND f.workspace_id=? AND f.project_id=? AND f.deleted_at IS NULL AND n.lease_id=? AND n.kind IN (?)`, [n, link.workspace_id, link.project_id, link.lease_id, SELF_KINDS]);
  if (!row || !(await visibleInspectionItems(link, row)).some((i) => Number(i.id) === Number(row.checklist_item_id))) return null;
  return readThumb(sys(link), n).catch(() => null);
}

// ---------- public writes: self-inspection (route 18) and the renewal signing link ----------
async function selfItem(link, input) {
  const n = await one("SELECT * FROM pm_inspections WHERE id=? AND lease_id=? AND workspace_id=? AND project_id=? AND kind IN ('move_in','move_out')",
    [idOf(input.inspection_id, 'Inspection'), link.lease_id, link.workspace_id, link.project_id]);
  if (!n) fail(404, 'Inspection not found');
  if (n.status !== 'scheduled') fail(409, 'This inspection is closed. Ask the office if something is missing.');
  const itemId = idOf(input.item_id, 'Item');
  const it = (await visibleInspectionItems(link, n)).find((i) => Number(i.id) === itemId);
  if (!it) fail(404, 'Item not found on this inspection');
  return { n, it };
}
// An answer and/or the done box, through the Field checklist store with no login (done_by stays empty), so the photo-stage
// rule applies as on the job page. Notes are staff-only and are not taken here.
export async function tenantFillItem(link, input) {
  const { n, it } = await selfItem(link, input);
  const scope = sys(link);
  if (input.value !== undefined && extras.VALUE_KINDS.includes(it.kind)) await extras.setChecklistItemValue(scope, { item_id: it.id, value: input.value });
  if (input.done !== undefined) await setChecklistItemDone(scope, { item_id: it.id, done: input.done });
  await tx(async (db) => {
    await writeLog(db, scope, n.job_id, 'inspection', `Item ${it.position} of ${INSPECTION_LABELS[n.kind]} inspection #${n.id} filled by the resident on the tenant portal`);
    await activity(db, scope, 'pm.tenant_portal.inspection', n.id, `item ${it.position}`);
  });
  return { inspection_id: Number(n.id), item_id: Number(it.id) };
}
// Where a portal photo lands (ingestUpload's extra): the inspection job, the item, the item's photo stage (else before for a
// move-in, after for a move-out). The upload is a guest upload: images only, taken_at = server time, no login.
export async function tenantPhotoTarget(link, fields) {
  const { n, it } = await selfItem(link, fields);
  const used = await one("SELECT COUNT(*) AS n FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND device='tenant portal' AND created_at > NOW() - INTERVAL 1 DAY", [link.workspace_id, link.project_id, n.job_id]);
  if (Number(used.n) >= PHOTOS_PER_DAY) fail(429, 'The photo limit for today has been reached. Try again tomorrow.');
  return { scope: sys(link), extra: { job_id: Number(n.job_id), checklist_item_id: Number(it.id), stage: it.required_photo_stage || (n.kind === 'move_in' ? 'before' : 'after'), device: 'tenant portal' } };
}
// "Review and sign" on the renewal offer: a one-time signing link (src/field/doc-signing.js) for the first tenant, made
// here because the staff link's token is never stored. An earlier portal-made link still pending is canceled first.
export async function signRenewal(link) {
  const r = await pendingRenewal(link);
  if (!r) fail(404, 'There is no renewal offer waiting on this lease.');
  const tenant = (await tenantsOf(reader, link.lease_id))[0];
  const scope = sys(link);
  const token = signingToken();
  await tx(async (db) => {
    const d = await db.get("SELECT id, job_id, name FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND access='customer' AND archived_at IS NULL AND (doc_type IS NULL OR doc_type<>'owner_insurance') FOR UPDATE", [r.document_id, link.workspace_id, link.project_id]);
    if (!d) fail(404, 'There is no renewal offer waiting on this lease.');
    await db.run("UPDATE field_document_sign_requests SET status='canceled' WHERE document_id=? AND workspace_id=? AND project_id=? AND status='pending' AND created_by IS NULL", [d.id, link.workspace_id, link.project_id]);
    await db.run(`INSERT INTO field_document_sign_requests (workspace_id, project_id, document_id, token, signer_name, signer_email, status, expires_at, created_by)
      VALUES (?,?,?,?,?,?,'pending', DATE_ADD(NOW(), INTERVAL 14 DAY), NULL)`, [link.workspace_id, link.project_id, d.id, tokenKey(token), String(tenant?.name || 'Resident').slice(0, 120), String(tenant?.email || '').slice(0, 191)]);
    await writeLog(db, scope, d.job_id, 'document', `Renewal offer "${d.name}" opened for signing from the tenant portal (lease #${link.lease_id}); the link is shown on the portal, not sent`);
    await activity(db, scope, 'pm.tenant_portal.renewal_sign', r.id, `lease ${link.lease_id}`);
  });
  return { url: `/sign/${token}` };
}
