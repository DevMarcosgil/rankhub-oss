// src/field/portal.js — round 12, track 2 (BQ-22, migration 129 field_portal_links): one customer portal page per job,
// /share/portal/<32 hex> (the /share/ prefix is public in security.js). Made and revoked from the job page (jobs.edit);
// a new link revokes the old one, and a revoked token is a 404. The page shows only what the customer already has or is
// meant to have:
//   status        the job's status, type, city and dates (src/field/share-pages.js publicJob: no street address, no
//                 customer name, no money)
//   proposals     sent / viewed / signed / declined / expired proposals of the job, as links to their own /p/<token> page
//   invoices      issued, partly paid and paid invoices of the job, as links to their own /d/<token> page
//   documents     job documents whose access is 'customer', downloaded through the portal token; only while the login
//                 that made the link holds documents.view (otherwise the section is omitted and /doc/<id> is a 404)
//   photos        photos of the job already in a live share link (gallery, timeline, guest or showcase), thumbs only,
//                 metadata stripped (photos.readThumb)
// Making and turning off a link needs jobs.edit and money.view (src/tools/field.js) because invoices and proposals are
// listed. Amounts are never printed here: a proposal or invoice shows its own numbers on its own page. Never notes, costs, A/P,
// commissions, the Job Log or a photo that is not shared.
import { CHANGE_REQUEST_ALLOWED_PROPOSAL_STATUSES, loadClientHubActivity } from './portal-client-hub.js';
import { pageOn as requestPageOn, getSettings as requestSettings } from './requests.js';
import { q, one } from '../db.js';
import { fail, idOf, tx } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { can } from './team.js';
import { photosForLink } from './share.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { brandOf, publicJob } from './share-pages.js';
import { readThumb } from './photos.js';
import { documentBytes } from './documents.js';
import { mintLink } from '../crm/public-links.js';

const TOKEN = /^[a-f0-9]{32}$/;
export const PROPOSAL_STATUSES = ['sent', 'viewed', 'signed', 'declined', 'expired'];
export const INVOICE_STATUSES = ['issued', 'partial', 'paid'];
const portalPath = token => `/share/portal/${token}`;
// Hashed tokens (migration 253): field_portal_links keeps token_hash + token_hint; the address is returned once, by createPortalLink.
const newToken = newHexToken;

async function jobRow(db, scope, jobId) {
  const j = await db.get('SELECT id, job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Job not found');
  await requireJobAccess(scope, j.id);
  return j;
}
const logLine = (db, scope, jobId, said) => db.run("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source) VALUES (?,?,?,'update_job',?,'app')", [scope.workspaceId, scope.projectId, jobId, said]);

// The job's live portal link, or null (staff view: the job page).
export async function portalForJob(scope, jobId) {
  const row = await one('SELECT id, token_hint, created_at, views, last_viewed_at FROM field_portal_links WHERE workspace_id=? AND project_id=? AND job_id=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, Number(jobId)]);
  return row ? { ...row, path: null } : null;
}
export async function createPortalLink(scope, input = {}) {
  return tx(async db => {
    const job = await jobRow(db, scope, input.job_id);
    await db.run('UPDATE field_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND job_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.projectId, job.id]);
    const token = newToken();
    await db.run('INSERT INTO field_portal_links (workspace_id, project_id, job_id, token_hash, token_hint, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, hashToken(token), tokenHint(token), scope.userId ?? null]);
    await logLine(db, scope, job.id, 'Customer portal link made (any earlier link turned off)');
    return { job_id: job.id, token, path: portalPath(token) };
  });
}
export async function revokePortalLink(scope, input = {}) {
  return tx(async db => {
    const job = await jobRow(db, scope, input.job_id);
    const r = await db.run('UPDATE field_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND job_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.projectId, job.id]);
    if (!r.affectedRows) fail(404, 'This job has no live portal link');
    await logLine(db, scope, job.id, 'Customer portal link turned off');
    return { job_id: job.id, revoked: true };
  });
}

// Public: the live link for a token, or null (unknown, revoked, or its job trashed).
export async function readPortalLink(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = await one(`SELECT l.*, j.contact_id FROM field_portal_links l JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    WHERE l.token_hash=? AND l.revoked_at IS NULL AND j.deleted_at IS NULL`, [hashToken(t)]);
  return row ? { ...row, token: t } : null; // the visitor's own token, for the page's /share/portal/<token>/... addresses
}
// The customer opens a proposal or invoice listed on the portal. A link for the visit is made server-side (hashed at
// rest; earlier links to the document are untouched) and the route redirects to it. Only documents the page lists qualify.
export async function portalOpenDocument(link, docId) {
  const id = Number(docId);
  if (!link || !Number.isSafeInteger(id) || id <= 0) return null;
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
  const prop = await one(`SELECT d.id FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND d.id=? AND p.deleted_at IS NULL AND p.status IN (${PROPOSAL_STATUSES.map(() => '?').join(',')})`, [link.workspace_id, link.project_id, link.job_id, id, ...PROPOSAL_STATUSES]);
  if (prop) return `/p/${await mintLink(scope, 'document', id, { source: 'portal' })}`;
  const inv = await one(`SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice' AND id=? AND status IN (${INVOICE_STATUSES.map(() => '?').join(',')})`, [link.workspace_id, link.project_id, link.job_id, id, ...INVOICE_STATUSES]);
  return inv ? `/d/${await mintLink(scope, 'document', id, { source: 'portal' })}` : null;
}
export async function bumpPortalViews(link) { await q('UPDATE field_portal_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=?', [link.id]); }

// The ids of the job's photos that sit in a live share link (and are not trashed).
export async function sharedPhotoIds(link) {
  const links = await q(`SELECT * FROM field_share_links WHERE workspace_id=? AND project_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
    AND (job_id=? OR (job_id IS NULL AND photo_ids IS NOT NULL))`, [link.workspace_id, link.project_id, link.job_id]);
  const ids = new Set();
  for (const l of links) {
    let pids = l.photo_ids;
    if (typeof pids === 'string') { try { pids = JSON.parse(pids); } catch { pids = []; } }
    for (const p of await photosForLink({ ...l, photo_ids: Array.isArray(pids) ? pids.map(Number) : [] })) ids.add(Number(p.id));
  }
  if (!ids.size) return [];
  const rows = await q(`SELECT id FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND id IN (${[...ids].map(() => '?').join(',')}) ORDER BY taken_at, id`, [link.workspace_id, link.project_id, link.job_id, ...ids]);
  return rows.map(r => Number(r.id));
}

// The public view model. Every field here is safe for the customer.
export async function portalView(link) {
  const s = [link.workspace_id, link.project_id, link.job_id];
  const [brand, job, proposals, invoices, documents, photoIds] = await Promise.all([
    brandOf(link.workspace_id),
    publicJob(link.workspace_id, link.project_id, link.job_id),
    q(`SELECT p.id, d.id AS doc_id, d.number, p.status, p.sent_at, p.signed_at FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
       WHERE p.workspace_id=? AND p.project_id=? AND p.job_id=? AND p.deleted_at IS NULL AND p.status IN (${PROPOSAL_STATUSES.map(() => '?').join(',')}) ORDER BY p.id`, [...s, ...PROPOSAL_STATUSES]),
    q(`SELECT id AS doc_id, number, status, issue_date, due_date FROM crm_documents WHERE workspace_id=? AND project_id=? AND field_job_id=? AND kind='invoice'
       AND status IN (${INVOICE_STATUSES.map(() => '?').join(',')}) ORDER BY id`, [...s, ...INVOICE_STATUSES]),
    portalDocuments(link),
    sharedPhotoIds(link),
  ]);
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id };
  const [clientHub, settings] = await Promise.all([
    loadClientHubActivity(scope, { contactId: link.contact_id ?? null, fieldJobId: link.job_id, proposalIds: proposals.map(p => p.id) }),
    requestPageOn() ? requestSettings(scope) : null,
  ]);
  const day = v => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
  const base = portalPath(link.token);
  const coverId = await portalCoverId(link, photoIds); // r13-field (JN #17)
  return {
    title: job ? `Project ${job.job_code}` : 'Your project', brand, token: link.token,
    job: job ? { job_code: job.job_code, type: job.type, status: job.status, city: job.city, started: job.started, finished: job.finished } : null,
    clientHub, publicRequestUrl: settings?.page_on ? settings.path : '',
    openProposals: proposals.filter(p => CHANGE_REQUEST_ALLOWED_PROPOSAL_STATUSES.includes(p.status))
      .map(p => ({ id: Number(p.id), status: p.status, title: p.number ? `Quote ${p.number}` : `Quote #${p.id}` })),
    proposals: proposals.map(p => ({ number: p.number || '', status: p.status, sent: day(p.sent_at), signed: day(p.signed_at), url: `${base}/open/${p.doc_id}` })),
    invoices: invoices.map(d => ({ number: d.number || '', status: d.status, issued: day(d.issue_date), due: day(d.due_date), url: `${base}/open/${d.doc_id}` })),
    ...(documents ? { documents: documents.map(d => ({ id: Number(d.id), name: d.name, size_bytes: Number(d.size_bytes), url: `${base}/doc/${d.id}` })) } : {}),
    photos: photoIds.map(id => ({ id, thumb_url: `${base}/thumb/${id}` })),
    cover: coverId ? { id: coverId, thumb_url: `${base}/thumb/${coverId}` } : null, // r13-field
  };
}
// ---- r13-field (JN #17): the job's cover photo heads the portal, but only when that photo is already one the portal
// shows (in a live share link of the job). A cover that is not shared stays off the public page.
export async function portalCoverId(link, photoIds) {
  const row = await one('SELECT cover_photo_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [link.job_id, link.workspace_id, link.project_id]);
  const id = Number(row?.cover_photo_id || 0);
  return id && photoIds.includes(id) ? id : null;
}
// ---- end r13-field ----

export async function portalThumb(link, id) {
  const n = Number(id);
  if (!link || !n || !(await sharedPhotoIds(link)).includes(n)) return null;
  return readThumb({ workspaceId: link.workspace_id, projectId: link.project_id }, n).catch(() => null);
}
// The documents section: the job's customer-access documents, or null (section omitted) when the login that made the
// link does not hold documents.view (unknown, deactivated or a role without it).
async function makerSeesDocuments(link) {
  if (link.created_by == null) return false;
  return can({ workspaceId: link.workspace_id, projectId: link.project_id, userId: Number(link.created_by) }, 'documents.view');
}
export async function portalDocuments(link) {
  if (!(await makerSeesDocuments(link))) return null;
  return q("SELECT id, name, mime, size_bytes, created_at FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND access='customer' AND archived_at IS NULL ORDER BY id", [link.workspace_id, link.project_id, link.job_id]);
}
// A download serves only a document the portal page lists (same rule as portalDocuments).
export async function portalDocument(link, id) {
  const n = Number(id);
  if (!link || !Number.isSafeInteger(n) || n <= 0) return null;
  const listed = await portalDocuments(link);
  if (!listed || !listed.some(d => Number(d.id) === n)) return null;
  const doc = await one("SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND access='customer' AND archived_at IS NULL", [n, link.workspace_id, link.project_id, link.job_id]);
  if (!doc) return null;
  const bytes = await documentBytes(doc).catch(() => null);
  return bytes ? { doc, bytes } : null;
}
