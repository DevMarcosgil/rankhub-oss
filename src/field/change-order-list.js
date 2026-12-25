// src/field/change-order-list.js — the Change orders tab: every change order across all proposals, with search and a status
// filter (Roofr lane H, GAP rows RX-w3-16, RX-w3-18). The stored statuses stay draft / sent / signed / declined; the labels the
// page shows are ours: Draft, Waiting for customer, Approved, Rejected. Pure helpers on top, SQL below.
import { q } from '../db.js';
import { jobFilterSql } from './job-access.js';
import { likeOf } from './proposal-lists.js';

export const CO_FILTERS = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'draft', label: 'Drafts', statuses: ['draft'] },
  { key: 'sent', label: 'Waiting for customer', statuses: ['sent'] },
  { key: 'approved', label: 'Approved', statuses: ['signed'] },
  { key: 'rejected', label: 'Rejected', statuses: ['declined'] },
];
export const CO_LABELS = { draft: 'Draft', sent: 'Waiting for customer', signed: 'Approved', declined: 'Rejected' };
export const coLabel = (status) => CO_LABELS[status] || String(status || '');
export const CO_LIMIT = 300;

export function parseCoQuery(qy = {}) {
  const f = CO_FILTERS.find(x => x.key === qy.status) || CO_FILTERS[0];
  return { q: String(qy.q ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 80), status: f.key, statuses: f.statuses };
}
export function totalsOf(rows) {
  const by = (st) => rows.filter(r => r.status === st);
  const sum = (a) => a.reduce((n, r) => n + Number(r.delta_cents || 0), 0);
  return { count: rows.length, approved_cents: sum(by('signed')), waiting_cents: sum(by('sent')), waiting: by('sent').length, approved: by('signed').length };
}

export async function listAllChangeOrders(scope, qy = {}) {
  const o = parseCoQuery(qy);
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (o.statuses) { w += ` AND co.status IN (${o.statuses.map(() => '?').join(',')})`; args.push(...o.statuses); }
  if (o.q) { const l = likeOf(o.q); w += ' AND (c.name LIKE ? OR j.address LIKE ? OR j.job_code LIKE ? OR d.number LIKE ? OR co.description LIKE ?)'; args.push(l, l, l, l, l); }
  const only = await jobFilterSql(scope, 'p.job_id');
  const rows = await q(`SELECT co.id, co.proposal_id, co.number, co.description, co.delta_cents, co.status, co.created_at, co.sent_at, co.signed_at, p.job_id, d.number AS proposal_number, j.job_code, j.address, c.name AS customer_name
    FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id JOIN crm_documents d ON d.id=p.document_id JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE co.workspace_id=? AND co.project_id=?${w}${only.sql} ORDER BY co.id DESC LIMIT ${CO_LIMIT}`, [...args, ...only.args]);
  const list = rows.map(r => ({ id: Number(r.id), proposal_id: Number(r.proposal_id), number: Number(r.number), description: r.description || '', delta_cents: Number(r.delta_cents), status: r.status, label: coLabel(r.status),
    created_at: r.created_at, sent_at: r.sent_at, signed_at: r.signed_at, job_id: Number(r.job_id), proposal_number: r.proposal_number || `draft #${r.proposal_id}`, job_code: r.job_code, address: r.address || '', customer: r.customer_name || '' }));
  return { query: o, rows: list, totals: totalsOf(list), capped: rows.length >= CO_LIMIT };
}
