// src/field/proposal-lists.js — the proposals list page (Roofr lane H, GAP rows RX-w3-01..15 and RX-w8-19/29): search, status
// groups, sortable columns, card / table view, job value, per-proposal history, mark won / lost by hand, make a copy, PDF
// snapshots, the "sent this month" counter, and the profit card. The top half is pure (tested without a database); the bottom half
// is the SQL. Our own words throughout: "Drafts", "Out for signature", "Won", "Lost" are labels for the statuses in STATUSES.
import { q, one } from '../db.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { autoDeleteAt, TRASH_AUTO_DELETE_DAYS } from './jobs-org.js'; // 915: the job Trash rolling-30-days rule, shared verbatim
import { stampNewProposal } from './rep-signature.js'; // RX-w3-38
import { tx, fail, idOf, activity } from '../crm/store.js';
import { jobFilterSql } from './job-access.js';
import { SELECT, viewOf, signedTotal, lockProposal, checkRevision, hasFieldJobIdColumn, KIND, sha256, pdfRel, writeStored, readStored, readProposal, listSends, reportBytes, photosFor, attachmentBytes, withPdfBusiness } from './proposals.js';
import { resolveSections, applyOp, coverInput } from './proposal-sections.js';
import { businessDay, fromBusinessTime, writeLog } from './store.js';

// ---------- pure ----------
export const GROUPS = [
  { key: 'all', label: 'All' }, { key: 'open', label: 'Open' }, { key: 'draft', label: 'Drafts' }, { key: 'sent', label: 'Out for signature' },
  { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }, { key: 'expired', label: 'Expired' },
];
export const SORTS = ['customer', 'amount', 'job_value', 'created', 'history'];
export const VIEW_MODES = ['cards', 'table'];
export const OUTCOMES = ['won', 'lost'];
export const LIST_LIMIT = 500;
export const SORT_LABELS = { customer: 'Customer', amount: 'Proposal amount', job_value: 'Job value', created: 'Date created', history: 'Latest activity' };
// Field look (2026-11-01, Roofr pattern): the page head carries one tab per group with its count (vm.head, page-head.ejs);
// every tab keeps the other filters (job, search, sort, view) so switching groups never drops them. Pure; tested in
// test/field-look3.pure.test.js.
export function proposalHeadTabs({ pid, query = {}, job = null, counts = {} }) {
  const current = GROUPS.some(g => g.key === query.group) ? query.group : 'all';
  const href = group => '/field/proposals?' + new URLSearchParams(Object.entries({ project: pid, job: job || '', q: query.q || '', group, sort: (query.dir === 'asc' ? '+' : '-') + (query.sort || 'created'), view: query.view || '' })
    .filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])).toString();
  return GROUPS.map(g => ({ label: `${g.label} (${Number(counts[g.key] || 0)})`, href: href(g.key), active: g.key === current }));
}

// The one group a proposal is shown under. A hand-set outcome wins; a signature is a win, a decline a loss.
// A voided proposal (915: killed by the trash confirm, or restored from the trash still voided) is dead: Lost.
export function groupOf(v) {
  if (v.outcome === 'won' || v.status === 'signed') return 'won';
  if (v.outcome === 'lost' || v.status === 'declined' || v.status === 'voided') return 'lost';
  if (v.expired || v.status === 'expired') return 'expired';
  return v.status === 'draft' ? 'draft' : 'sent';
}
export const inGroup = (group, v) => group === 'all' || (group === 'open' ? ['draft', 'sent'].includes(groupOf(v)) : groupOf(v) === group);
export const groupLabel = (v) => {
  const g = groupOf(v); const base = GROUPS.find(x => x.key === g).label;
  if (v.outcome && g === v.outcome) return `${base} (marked by hand)`;
  return g === 'sent' && v.status === 'partially_signed' ? 'Waiting on co-signer' : base;
};

export function parseSort(raw) {
  const s = String(raw ?? '').trim();
  const desc = s.startsWith('-');
  const key = s.replace(/^[-+]/, '');
  if (!SORTS.includes(key)) return { key: 'created', dir: 'desc' };
  return { key, dir: desc || (!s.startsWith('+') && key !== 'customer') ? 'desc' : 'asc' };
}
export function parseListQuery(qy = {}) {
  const group = GROUPS.some(g => g.key === qy.group) ? qy.group : 'all';
  return { q: String(qy.q ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80), group, ...(() => { const s = parseSort(qy.sort); return { sort: s.key, dir: s.dir }; })(), view: VIEW_MODES.includes(qy.view) ? qy.view : 'cards', job_id: Number(qy.job) > 0 ? Number(qy.job) : null };
}
export const likeOf = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`;
export const sortParam = (key, current) => (current.sort === key ? (current.dir === 'asc' ? `-${key}` : `+${key}`) : key === 'customer' ? `+${key}` : `-${key}`);

// Proposal amount: the signed total once signed, else the lowest priced option (and the highest, for a range).
export function amountOf(v) {
  const signed = ['signed', 'partially_signed'].includes(v.status) ? signedTotal(v) : null;
  if (signed != null) return { cents: signed, max: signed };
  const t = (v.options || []).filter(o => o.ready && o.total_cents != null).map(o => Number(o.total_cents));
  return t.length ? { cents: Math.min(...t), max: Math.max(...t) } : { cents: null, max: null };
}
// Job value: what the job is worth after the change orders that were signed. Only a signed proposal has one.
export function jobValueOf(v, signedChangeCents = 0) {
  if (v.status !== 'signed') return null;
  const base = signedTotal(v);
  return base == null ? null : base + Number(signedChangeCents || 0);
}

const ts = (x) => (x ? new Date(x).getTime() || 0 : 0);
// Everything that happened to a proposal, oldest first. Derived from the proposal's own timestamps, its sends, and the rows in
// field_proposal_events (won / lost / copy / snapshot). creator is the display name of created_by.
export function eventsOf(v, { sends = [], stored = [], creator = '' } = {}) {
  const ev = [];
  const add = (kind, at, label) => { if (at) ev.push({ kind, at, label }); };
  add('created', v.created_at, `Drafted${creator ? ` by ${creator}` : ''}`);
  add('sent', v.sent_at, `Ready to share${v.number ? ` as ${v.number}` : ''}`);
  for (const s of sends) add(s.channel === 'sms' ? 'texted' : 'emailed', s.created_at, `${s.channel === 'sms' ? 'Texted' : 'Emailed'}${s.destination ? ` to ${s.destination}` : ''}`);
  add('viewed', v.views?.first_at || v.viewed_at, `Opened by the customer${v.views?.count > 1 ? ` (${v.views.count} opens)` : ''}`);
  add('cosigned', v.partially_signed_at, 'First signature received, waiting on the co-signer');
  add('signed', v.signed_at, 'Signed');
  add('declined', v.declined_at, `Declined${v.decline_reason ? `: ${v.decline_reason}` : ''}`);
  if (v.expired || v.status === 'expired') add('expired', v.expires_at, 'Link expired');
  for (const s of stored) add(s.kind, s.created_at, s.note || s.kind);
  return ev.sort((a, b) => ts(a.at) - ts(b.at));
}
export const lastEvent = (events) => (events.length ? events[events.length - 1] : null);

export function cardOf(v, { signedChangeCents = 0, creator = '', events = [] } = {}) {
  const a = amountOf(v);
  const last = lastEvent(events);
  return {
    id: v.id, revision: v.revision, number: v.number, title: v.number || `Draft #${v.id}`, status: v.status, group: groupOf(v), label: groupLabel(v), outcome: v.outcome || null,
    customer: v.customer?.name || v.job.customer_name, cosigner_extra: v.cosigner ? 1 : 0, job_id: v.job.id, job_code: v.job.job_code, address: v.job.address,
    amount_cents: a.cents, amount_max_cents: a.max, job_value_cents: jobValueOf(v, signedChangeCents), created_at: v.created_at, created_by: creator,
    last: last ? { kind: last.kind, label: last.label, at: last.at } : null, events: events.slice(-12).reverse(), copied_from: v.copied_from ?? null,
    can_mark: canMark(v), has_pdf: !!(v.pdf_path || v.signed_pdf_path), views: v.views && v.views.count ? { count: Number(v.views.count), last_at: v.views.last_at || null } : null, // r13: customer opens, kept in the list
  };
}
export function sortCards(cards, key, dir) {
  const val = { customer: c => String(c.customer || '').toLowerCase(), amount: c => c.amount_cents, job_value: c => c.job_value_cents, created: c => ts(c.created_at), history: c => ts(c.last?.at || c.created_at) }[key] || (c => ts(c.created_at));
  const sign = dir === 'asc' ? 1 : -1;
  // A missing amount sorts last whichever way you sort; ties fall back to newest first.
  return cards.slice().sort((x, y) => {
    const a = val(x); const b = val(y);
    if (a == null && b == null) return y.id - x.id;
    if (a == null) return 1;
    if (b == null) return -1;
    return a < b ? -sign : a > b ? sign : y.id - x.id;
  });
}
// A proposal that went out can be marked by hand; a draft cannot, a signed one is already a win, a voided one is dead.
export const canMark = (v) => v.status !== 'draft' && v.status !== 'signed' && v.status !== 'voided';
export function outcomeInput(input = {}, v) {
  const o = String(input.outcome ?? '').toLowerCase();
  if (o !== '' && !OUTCOMES.includes(o)) fail(400, 'Mark a proposal as won or lost, or clear the mark');
  if (!canMark(v)) fail(409, v.status === 'draft' ? 'Send the proposal before marking it won or lost' : 'A signed proposal is already won');
  return { outcome: o || null, note: String(input.note ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) };
}
// Start of this month in the business time zone, as the instant the SQL compares against.
export function monthStart(now = new Date()) {
  const day = businessDay(now).date;
  return fromBusinessTime(`${day.slice(0, 7)}-01`, '00:00');
}

// The Estimate totals card: cost of goods, gross profit, the subtotal, and the same after the discount ("adjusted").
export function profitCard(o) {
  if (!o || !o.ready || o.cost_cents == null) return { available: false, reason: o && o.ready ? 'No cost on this option (priced per square).' : 'Option not priced yet.' };
  const cogs = Number(o.cost_cents); const sub = Number(o.subtotal_cents); const disc = Number(o.discount_cents) || 0; const net = sub - disc;
  const pct = (profit, base) => (base > 0 ? Math.round(profit * 10000 / base) : 0);
  return { available: true, cogs_cents: cogs, subtotal_cents: sub, gross_profit_cents: sub - cogs, margin_bp: pct(sub - cogs, sub), discount_cents: disc, adjusted_subtotal_cents: net, adjusted_gross_profit_cents: net - cogs, adjusted_margin_bp: pct(net - cogs, net) };
}

// ---------- database ----------
const recordIn = (db, scope, proposalId, kind, note) => db.run('INSERT INTO field_proposal_events (workspace_id, project_id, proposal_id, kind, note, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, proposalId, kind, String(note).slice(0, 250), scope.userId ?? null]);

export async function listPage(scope, qy = {}) {
  const o = parseListQuery(qy);
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (o.job_id) { w += ' AND p.job_id=?'; args.push(o.job_id); }
  if (o.q) { const l = likeOf(o.q); w += ' AND (c.name LIKE ? OR c.email LIKE ? OR j.address LIKE ? OR j.job_code LIKE ? OR d.number LIKE ?)'; args.push(l, l, l, l, l); }
  const only = await jobFilterSql(scope, 'p.job_id');
  const rows = await q(`${SELECT} WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL${w}${only.sql} ORDER BY p.id DESC LIMIT ${LIST_LIMIT}`, [...args, ...only.args]);
  const views = rows.map(r => viewOf(r));
  const ids = views.map(v => v.id);
  const cos = ids.length ? await q(`SELECT proposal_id, SUM(delta_cents) AS d FROM field_change_orders WHERE status='signed' AND proposal_id IN (${ids.map(() => '?').join(',')}) GROUP BY proposal_id`, ids) : [];
  const coBy = new Map(cos.map(c => [Number(c.proposal_id), Number(c.d)]));
  const userIds = [...new Set(rows.map(r => r.created_by).filter(Boolean))];
  const users = userIds.length ? await q(`SELECT id, name, email FROM users WHERE workspace_id=? AND id IN (${userIds.map(() => '?').join(',')})`, [scope.workspaceId, ...userIds]) : [];
  const nameBy = new Map(users.map(u => [Number(u.id), u.name || u.email || '']));
  const stored = ids.length ? await q(`SELECT proposal_id, kind, note, created_at FROM field_proposal_events WHERE workspace_id=? AND project_id=? AND proposal_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...ids]) : [];
  const storedBy = new Map();
  for (const s of stored) storedBy.set(Number(s.proposal_id), [...(storedBy.get(Number(s.proposal_id)) || []), s]);
  const counts = Object.fromEntries(GROUPS.map(g => [g.key, 0]));
  const cards = [];
  for (const [i, v] of views.entries()) {
    counts.all += 1; counts[groupOf(v)] += 1; if (inGroup('open', v)) counts.open += 1;
    if (!inGroup(o.group, v)) continue;
    const creator = nameBy.get(Number(rows[i].created_by)) || '';
    const events = eventsOf(v, { stored: storedBy.get(v.id) || [], creator });
    cards.push(cardOf(v, { signedChangeCents: coBy.get(v.id) || 0, creator, events }));
  }
  const sent = await one('SELECT COUNT(*) AS n FROM field_proposals WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND sent_at >= ?', [scope.workspaceId, scope.projectId, monthStart()]);
  return { query: o, cards: sortCards(cards, o.sort, o.dir), counts, sent_this_month: Number(sent?.n || 0), capped: rows.length >= LIST_LIMIT };
}

// The full history for one proposal (the expandable log on a list row and the proposal page).
export async function historyOf(scope, id) {
  const v = await readProposal(scope, id);
  const sends = v.status === 'draft' ? [] : await listSends(scope, v.id);
  const stored = await q('SELECT kind, note, created_at FROM field_proposal_events WHERE workspace_id=? AND project_id=? AND proposal_id=? ORDER BY id', [scope.workspaceId, scope.projectId, v.id]);
  const row = await one('SELECT u.name, u.email FROM field_proposals p LEFT JOIN users u ON u.id=p.created_by AND u.workspace_id=p.workspace_id WHERE p.id=? AND p.workspace_id=? AND p.project_id=?', [v.id, scope.workspaceId, scope.projectId]);
  return eventsOf(v, { sends, stored, creator: row?.name || row?.email || '' });
}

export async function setOutcome(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    checkRevision(p, input);
    const v = { status: p.status };
    const o = outcomeInput(input, v);
    await db.run('UPDATE field_proposals SET outcome=?, outcome_at=?, outcome_by=?, outcome_note=? WHERE id=? AND workspace_id=? AND project_id=?', [o.outcome, o.outcome ? new Date() : null, o.outcome ? scope.userId ?? null : null, o.outcome ? o.note || null : null, p.id, scope.workspaceId, scope.projectId]);
    const said = o.outcome ? `Marked ${o.outcome} by hand${o.note ? `: ${o.note}` : ''}` : 'Won / lost mark cleared';
    await recordIn(db, scope, p.id, o.outcome || 'reopened', said);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}: ${said}`);
    await activity(db, scope, 'field.proposal.outcome', p.id, o.outcome || 'cleared');
    return { id: Number(p.id), outcome: o.outcome };
  });
}

// A copy is a new draft on the same job: same options, edits, texts, sections and cover; no number, no signature, no link, no sends.
const COPY_COLS = ['measure_id', 'template_id', 'template_name', 'options', 'measure_totals', 'show_qty', 'show_unit_price', 'cover_photo_id', 'photo_ids', 'attach_report', 'intro', 'terms', 'warranty',
  'discount_cents', 'discount_pct', 'tax_rate_bp', 'waste_pct', 'per_sq', 'photo_markup', 'report_pages', 'option_edits', 'multi_select', 'cosigner_name', 'cosigner_email', 'cover_layout', 'cover_title', 'sections', 'product_specs'];
export async function copyProposal(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [p.document_id, scope.workspaceId, scope.projectId]);
    if (!doc) fail(404, 'Proposal not found');
    const linkJob = await hasFieldJobIdColumn();
    const title = String(`Copy of ${doc.title || `proposal #${p.id}`}`).slice(0, 160);
    const d = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, contact_id, opportunity_id${linkJob ? ', field_job_id' : ''}, title, currency, tax_rate_bp, terms, public_token, created_by) VALUES (?,?,?,?,?${linkJob ? ',?' : ''},?,'USD',?,'',?,?)`,
      [scope.workspaceId, scope.projectId, KIND, doc.contact_id, doc.opportunity_id ?? null, ...(linkJob ? [p.job_id] : []), title, doc.tax_rate_bp ?? p.tax_rate_bp, null, scope.userId ?? null]);
    // Options keep their prices; a copy starts as a draft so Send re-checks every figure.
    const r = await db.run(`INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, copied_from, created_by, ${COPY_COLS.join(', ')})
      SELECT workspace_id, project_id, ?, job_id, id, ?, ${COPY_COLS.join(', ')} FROM field_proposals WHERE id=?`, [d.insertId, scope.userId ?? null, p.id]);
    await stampNewProposal(db, scope, r.insertId, p.job_id); // RX-w3-38: a copy is a new proposal, so it follows the setting as it is now
    await recordIn(db, scope, r.insertId, 'copied', `Copied from ${doc.number || `draft #${p.id}`}`);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${r.insertId} drafted as a copy of ${doc.number || `#${p.id}`}`);
    await activity(db, scope, 'field.proposal.copied', r.insertId, doc.number || String(p.id));
    return { id: Number(r.insertId), document_id: Number(d.insertId), copied_from: Number(p.id) };
  });
}

// ---------- PDF snapshots (versions) ----------
export async function listVersions(scope, proposalId) {
  return (await q('SELECT id, version_no, pdf_sha256, bytes, note, created_by, created_at FROM field_proposal_versions WHERE workspace_id=? AND project_id=? AND proposal_id=? ORDER BY version_no DESC', [scope.workspaceId, scope.projectId, idOf(proposalId, 'Proposal')]))
    .map(r => ({ ...r, id: Number(r.id), version_no: Number(r.version_no), bytes: Number(r.bytes) }));
}
// Renders the proposal as it reads right now (signed copy when it is signed) and keeps those bytes as the next version.
export async function snapshotVersion(scope, input) {
  const v = await readProposal(scope, input.id);
  const pdfMod = await import('./pdf.js');
  const signed = v.status === 'signed' && v.signed_pdf_path;
  let bytes;
  if (signed) bytes = await readStored(v.signed_pdf_path);
  else bytes = Buffer.from(await pdfMod.proposalPdf(await withPdfBusiness(scope, v), { signed: false, at: v.sent_at, report: await reportBytes(scope, v), photos: await photosFor(scope, v), attachments: await attachmentBytes(scope, v.id) }));
  if (!bytes) fail(404, 'The stored PDF is missing');
  return tx(async db => {
    const p = await lockProposal(db, scope, v.id);
    const last = await db.get('SELECT COALESCE(MAX(version_no),0) AS n FROM field_proposal_versions WHERE proposal_id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    const n = Number(last?.n || 0) + 1;
    const rel = pdfRel(scope.workspaceId, v.job.job_code, `Proposal-${p.id}-v${n}.pdf`);
    await writeStored(rel, bytes);
    const note = String(input.note || '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 120) || (signed ? 'Signed copy' : v.status === 'draft' ? 'Draft copy' : 'Customer copy as sent');
    const r = await db.run('INSERT INTO field_proposal_versions (workspace_id, project_id, proposal_id, version_no, pdf_path, pdf_sha256, bytes, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, n, rel, sha256(bytes), bytes.length, note, scope.userId ?? null]);
    await recordIn(db, scope, p.id, 'snapshot', `PDF snapshot v${n} saved`);
    return { id: Number(r.insertId), version_no: n, bytes: bytes.length, pdf_sha256: sha256(bytes) };
  });
}
export async function versionBytes(scope, proposalId, versionNo) {
  await readProposal(scope, proposalId); // ownership + job access
  const r = await one('SELECT pdf_path, version_no FROM field_proposal_versions WHERE workspace_id=? AND project_id=? AND proposal_id=? AND version_no=?', [scope.workspaceId, scope.projectId, idOf(proposalId, 'Proposal'), Number(versionNo) || 0]);
  if (!r) return null;
  const bytes = await readStored(r.pdf_path);
  return bytes ? { bytes, name: `Proposal-${proposalId}-v${r.version_no}.pdf` } : null;
}

// ---------- builder: sections, cover, customer, related links ----------
// Sections and the cover are the customer-facing layout, so they are editable only while the proposal is a draft.
export async function saveLayout(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    checkRevision(p, input);
    if (p.status !== 'draft') fail(409, 'A proposal that was already sent is frozen: copy it to change the layout');
    const cover = coverInput(input, p);
    const list = input.op === 'cover' ? resolveSections(p.sections) : applyOp(resolveSections(p.sections), input);
    await db.run('UPDATE field_proposals SET sections=?, cover_layout=?, cover_title=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(list), cover.cover_layout, cover.cover_title, p.id, scope.workspaceId, scope.projectId]);
    return { id: Number(p.id), revision: Number(p.revision) + 1, sections: list.length };
  });
}
// Edit the customer on the job from inside the proposal (name, email, phone). A draft only: a sent proposal froze its snapshot.
export async function updateCustomer(scope, input) {
  const name = String(input.customer_name ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 160);
  const email = String(input.customer_email ?? '').trim().slice(0, 190);
  const phone = String(input.customer_phone ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 40);
  if (!name) fail(400, 'The customer needs a name');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'That email address does not look right');
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    checkRevision(p, input);
    if (p.status !== 'draft') fail(409, 'This proposal was already sent: the customer is part of what was sent');
    const job = await db.get('SELECT contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job_id, scope.workspaceId, scope.projectId]);
    if (!job || !job.contact_id) fail(400, 'This job has no customer to edit');
    if (email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND id<>?', [scope.projectId, email, job.contact_id])) fail(409, 'Another customer in this project already uses that email address');
    await db.run('UPDATE crm_contacts SET name=?, email=?, phone=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [name, email || null, phone, job.contact_id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, p.job_id, KIND, `Customer details edited from proposal #${p.id}`);
    await db.run('UPDATE field_proposals SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    return { id: Number(p.id), contact_id: Number(job.contact_id), revision: Number(p.revision) + 1 };
  });
}
// The related block: the template it came from, the job, and the proposal it was copied from, as links.
export function relatedLinks(v, pid) {
  const out = [{ label: `Job ${v.job.job_code}`, href: `/field/job?project=${pid}&job=${v.job.id}` }];
  if (v.template_id) out.push({ label: `Template: ${v.template_name}`, href: `/field/templates?project=${pid}&template=${v.template_id}` });
  if (v.copied_from) out.push({ label: `Copied from proposal #${v.copied_from}`, href: `/field/proposal?project=${pid}&id=${v.copied_from}` });
  return out;
}

// ================= Trash (915, Dec 20 2026 — Marcos's order) =================
// Move to trash on the list and the detail page; a per-project Trash view with Restore and Delete
// permanently; rolling 30-day auto-delete through the hourly sweep (src/field/trash-purge.js). The
// statuses that mean the customer has the proposal — sent, viewed, partially signed, signed — may
// only be trashed behind a confirm that VOIDS the proposal first, in the same action: its status
// becomes 'voided', so a customer-held link resolves to the voided state (never a silent 404) and
// can no longer be signed. Drafts, declined and expired proposals trash with no extra step.
// Restore returns the pre-trash status, except a voided proposal restores as voided — a restore
// never resurrects a voided proposal back to sent or signed.
export const TRASH_VOID_STATUSES = ['sent', 'viewed', 'partially_signed', 'signed'];
const confirmVoidOf = (input) => input?.confirm_void === true || /^(1|true|on|yes)$/i.test(String(input?.confirm_void ?? input?.confirm ?? ''));

export async function trashProposal(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id, { allowTrashed: true });
    if (p.deleted_at) return { id: Number(p.id), changed: false, voided: p.status === 'voided' };
    checkRevision(p, input);
    const voiding = TRASH_VOID_STATUSES.includes(p.status);
    if (voiding && !confirmVoidOf(input)) {
      fail(409, `This proposal was ${p.status === 'signed' ? 'signed by the customer' : 'sent to the customer'}. Moving it to the trash voids it first — the customer link will show it as voided. Confirm the void to continue.`);
    }
    if (voiding) {
      await db.run("UPDATE field_proposals SET status='voided', status_before_trash=?, deleted_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [p.status, p.id, scope.workspaceId, scope.projectId]);
      await db.run("UPDATE crm_documents SET status='voided', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [p.document_id, scope.workspaceId, scope.projectId]);
    } else {
      await db.run('UPDATE field_proposals SET status_before_trash=?, deleted_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [p.status, p.id, scope.workspaceId, scope.projectId]);
    }
    await recordIn(db, scope, p.id, 'trashed', voiding ? `Voided and moved to the trash (was ${p.status})` : 'Moved to the trash');
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}${voiding ? ' voided and' : ''} moved to the trash`);
    await activity(db, scope, 'field.proposal.trashed', p.id, voiding ? 'voided' : p.status);
    return { id: Number(p.id), changed: true, voided: voiding, status: voiding ? 'voided' : p.status };
  });
}

export async function restoreProposal(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id, { allowTrashed: true });
    if (!p.deleted_at) fail(409, 'This proposal is not in the trash.');
    // A voided proposal restores as voided; anything else returns to the status it was trashed with.
    const status = p.status === 'voided' ? 'voided' : (p.status_before_trash || p.status);
    await db.run('UPDATE field_proposals SET status=?, deleted_at=NULL, status_before_trash=NULL, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, p.id, scope.workspaceId, scope.projectId]);
    if (status === 'voided') await db.run("UPDATE crm_documents SET status='voided', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [p.document_id, scope.workspaceId, scope.projectId]);
    await recordIn(db, scope, p.id, 'restored', `Restored from the trash${status === 'voided' ? ' (still voided)' : ''}`);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id} restored from the trash${status === 'voided' ? ' (still voided)' : ''}`);
    await activity(db, scope, 'field.proposal.restored', p.id, status);
    return { id: Number(p.id), status };
  });
}

// The Trash view: this project's trashed proposals, newest first, each with its own auto-delete date.
export async function listProposalTrash(scope) {
  const only = await jobFilterSql(scope, 'p.job_id');
  const rows = await q(`${SELECT} WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NOT NULL${only.sql} ORDER BY p.deleted_at DESC, p.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId, ...only.args]);
  return rows.map(r => { const v = viewOf(r); return { ...v, options: v.options.map(o => ({ key: o.key, label: o.label, ready: o.ready, total_cents: o.total_cents })), auto_delete_at: autoDeleteAt(r.deleted_at)?.toISOString() ?? null }; });
}

// Permanent delete: owner only, and only for a proposal already in the trash. Everything the proposal
// owns goes with it (attachments and their files, versions and their PDFs, sends, events, change
// orders, the proposal row and its crm_documents row). Committed records refuse, the purgeJob rule:
// a signed change order or a material order keeps the proposal on file, and the auto-delete sweep
// then skips it instead of forcing the delete.
export async function purgeProposal(scope, input) {
  if (scope.role !== 'owner') fail(403, 'Only the workspace owner can delete a proposal permanently.');
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id, { allowTrashed: true });
    if (!p.deleted_at) fail(409, 'Move the proposal to the trash first; only a proposal in the trash can be deleted permanently.');
    const ids = [p.id, scope.workspaceId, scope.projectId];
    const signedCo = await db.get("SELECT COUNT(*) AS n FROM field_change_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? AND status='signed'", ids);
    if (Number(signedCo?.n || 0)) fail(409, 'This proposal has a signed change order and must stay on file.');
    const orders = await db.get('SELECT COUNT(*) AS n FROM field_material_orders WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids).catch(() => ({ n: 0 }));
    if (Number(orders?.n || 0)) fail(409, 'This proposal has a material order and must stay on file.');
    const files = new Set();
    for (const f of await db.all('SELECT DISTINCT storage_path FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids)) if (f.storage_path) files.add(f.storage_path);
    for (const f of await db.all('SELECT DISTINCT pdf_path FROM field_proposal_versions WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids)) if (f.pdf_path) files.add(f.pdf_path);
    if (p.pdf_path) files.add(p.pdf_path);
    if (p.signed_pdf_path) files.add(p.signed_pdf_path);
    await db.run('DELETE FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM field_proposal_versions WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    for (const rel of files) {
      const shared = await db.get('SELECT COUNT(*) AS n FROM field_proposal_attachments WHERE workspace_id=? AND storage_path=?', [scope.workspaceId, rel]);
      const sharedV = await db.get('SELECT COUNT(*) AS n FROM field_proposal_versions WHERE workspace_id=? AND pdf_path=?', [scope.workspaceId, rel]);
      const sharedP = await db.get('SELECT COUNT(*) AS n FROM field_proposals WHERE workspace_id=? AND (pdf_path=? OR signed_pdf_path=?) AND id<>?', [scope.workspaceId, rel, rel, p.id]);
      if (!Number(shared.n) && !Number(sharedV.n) && !Number(sharedP.n)) db.after(() => fs.rm(path.join(config.fileStorageDir, rel), { force: true }).catch(() => {}));
    }
    await db.run('DELETE FROM field_proposal_sends WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM field_proposal_events WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM field_change_orders WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_proposals SET copied_from=NULL WHERE copied_from=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_chat_messages SET proposal_id=NULL WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_proposal_ai_runs SET proposal_id=NULL WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [p.document_id, scope.workspaceId]);
    await db.run('DELETE FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [p.document_id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id} permanently deleted from the trash`);
    await activity(db, scope, 'field.proposal.deleted', p.id, 'From the trash');
    return { id: Number(p.id), job_id: Number(p.job_id), deleted: true };
  });
}

// ---- Trash auto-delete: rolling 30 days from each proposal's own trash date (Marcos, Dec 20 2026) ----
// The scheduler's sweep (src/field/trash-purge.js, hourly from src/worker.js): every proposal at or
// past its auto-delete date, oldest first, bounded per pass, through purgeProposal under each
// workspace's owner scope — a proposal the purge refuses (signed change order, material order) is
// skipped and counted, never force-deleted.
export async function purgeExpiredProposalTrash({ now = new Date(), limit = 50, log = () => {} } = {}) {
  const cutoff = new Date(now.getTime() - TRASH_AUTO_DELETE_DAYS * 86400000);
  const workspaces = await q('SELECT id FROM workspaces ORDER BY id');
  const due = [];
  for (const w of workspaces) {
    if (due.length >= limit) break;
    const rows = await q('SELECT id, workspace_id, project_id FROM field_proposals WHERE workspace_id=? AND deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY deleted_at ASC, id ASC LIMIT ?', [w.id, cutoff, Math.max(1, Math.min(500, Number(limit) || 50)) - due.length]);
    due.push(...rows);
  }
  const out = { due: due.length, purged: 0, skipped: 0 };
  for (const row of due) {
    const owner = await one('SELECT id FROM users WHERE workspace_id=? AND role=? ORDER BY id LIMIT 1', [row.workspace_id, 'owner']);
    if (!owner) { out.skipped++; log('warn', `proposal trash auto-delete: no owner on workspace ${row.workspace_id}, proposal ${row.id} kept`); continue; }
    try {
      await purgeProposal({ workspaceId: Number(row.workspace_id), projectId: Number(row.project_id), userId: Number(owner.id), role: 'owner' }, { id: row.id });
      out.purged++;
      log('info', `proposal trash auto-delete: purged proposal ${row.id} (30 days in trash)`);
    } catch (e) {
      out.skipped++;
      log('warn', `proposal trash auto-delete: proposal ${row.id} kept: ${e.message}`);
    }
  }
  return out;
}
