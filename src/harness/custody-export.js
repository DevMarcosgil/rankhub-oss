// Harness Stage 9 — Custody Export (flag HARNESS_CUSTODY_EXPORT, default
// off; absent from secrets = off). One owner-session-only action — the
// route in src/ros/harness-custody-plugin.js resolves its scope through
// ownerPageScope, so API keys are refused by construction — that exports
// the caller's WHOLE workspace as a single downloadable bundle:
//
//   { format: 'rankhub-custody-export', format_version: 1, exported_at,
//     manifest: { workspace_id, exported_by_user_id, sections: {...counts},
//                 harness_package_included, checksum_sha256 },
//     projects: [...], jobs: [...field_jobs rows...],
//     books: { accounts: [...], summary: { entries, lines, debit_cents,
//              credit_cents } },
//     brain_documents: [...WITH body and provenance...],
//     harness_package: <the 8d package export (packaging-io buildExport)>
//                      or null with manifest.harness_package_note }
//
// Read-only by construction: every read below is a SELECT scoped by
// workspace_id (and project_id where the table carries one), and the 8d
// export is itself a read. Nothing here writes, deletes or mutates —
// custody means the owner can take their data and leave, not that leaving
// changes anything behind.
//
// Tenant isolation is the External User standard, proven in the suite: every
// section is built from workspace-scoped queries only, so a second
// workspace's export contains none of the first workspace's data.

import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { buildExport } from './packaging-io.js';

export const CUSTODY_FORMAT = 'rankhub-custody-export';
export const CUSTODY_FORMAT_VERSION = 1;
export const custodyExportEnabled = () => !!config.harness?.custodyExport;

const fail = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const num = (v) => Number(v || 0);

async function collectProjects(ws) {
  const rows = await q('SELECT id, name, domain, created_at FROM projects WHERE workspace_id = ? ORDER BY id', [ws]);
  return rows.map((r) => ({ id: num(r.id), name: r.name, domain: r.domain, created_at: r.created_at }));
}

async function collectJobs(ws) {
  const rows = await q(`SELECT id, project_id, job_code, book, contact_id, company, status, type, address,
      lead_source, sales_rep, squares, description, price_cents, crew,
      date_received, date_sales, date_contract, date_completed, archived_at, created_at, updated_at
    FROM field_jobs WHERE workspace_id = ? ORDER BY project_id, id`, [ws]);
  return rows.map((r) => ({ ...r, id: num(r.id), project_id: num(r.project_id), price_cents: r.price_cents == null ? null : num(r.price_cents) }));
}

async function collectBooks(ws) {
  const accounts = await q('SELECT id, project_id, number, name, type, detail_type, active FROM books_accounts WHERE workspace_id = ? ORDER BY project_id, number', [ws]);
  const totals = await one(`SELECT COUNT(DISTINCT j.id) AS entries, COUNT(l.id) AS line_count,
      COALESCE(SUM(l.debit_cents), 0) AS debit_cents, COALESCE(SUM(l.credit_cents), 0) AS credit_cents
    FROM books_journal j LEFT JOIN books_journal_lines l
      ON l.journal_id = j.id AND l.workspace_id = j.workspace_id AND l.project_id = j.project_id
    WHERE j.workspace_id = ?`, [ws]);
  return {
    accounts: accounts.map((r) => ({ id: num(r.id), project_id: num(r.project_id), number: r.number, name: r.name, type: r.type, detail_type: r.detail_type, active: !!r.active })),
    summary: {
      entries: num(totals?.entries), lines: num(totals?.line_count),
      debit_cents: num(totals?.debit_cents), credit_cents: num(totals?.credit_cents),
    },
  };
}

// Brain documents WITH provenance — the custody bundle carries the body
// and the provenance record for every document in the workspace, all
// statuses (a draft or archived document is still the owner's data).
async function collectBrainDocuments(ws) {
  const rows = await q(`SELECT id, project_id, collection, source_type, source_ref, slug, title, description,
      body_md, summary, references_json, provenance_json, content_hash, version, status, source_id, created_at, updated_at
    FROM brain_documents WHERE workspace_id = ? ORDER BY id`, [ws]);
  return rows.map((r) => ({
    id: num(r.id), project_id: r.project_id == null ? null : num(r.project_id),
    collection: r.collection, source_type: r.source_type, source_ref: r.source_ref,
    slug: r.slug, title: r.title, description: r.description, body_md: r.body_md, summary: r.summary,
    references: parseJson(r.references_json), provenance: parseJson(r.provenance_json),
    content_hash: r.content_hash, version: num(r.version), status: r.status,
    source_id: r.source_id == null ? null : num(r.source_id),
    created_at: r.created_at, updated_at: r.updated_at,
  }));
}

export async function buildCustodyExport(workspaceId, { actor = {} } = {}) {
  if (!custodyExportEnabled()) {
    throw fail('custody_export_disabled', 'Custody export is not enabled in this workspace (HARNESS_CUSTODY_EXPORT is off).', 404);
  }
  const ws = Number(workspaceId);
  const wsRow = await one('SELECT id, name FROM workspaces WHERE id = ?', [ws]);
  if (!wsRow) throw fail('not_found', 'workspace not found', 404);

  const projects = await collectProjects(ws);
  const jobs = await collectJobs(ws);
  const books = await collectBooks(ws);
  const brainDocuments = await collectBrainDocuments(ws);

  // The existing 8d package export rides inside the bundle. It has its own
  // gate (HARNESS_CUSTOM_TOOLS): while that is off the section is honestly
  // absent — recorded in the manifest, never faked.
  let harnessPackage = null;
  let harnessPackageNote = null;
  try {
    harnessPackage = await buildExport(ws);
  } catch (e) {
    harnessPackageNote = e.code || 'package_export_unavailable';
  }

  const sections = {
    projects,
    jobs,
    books,
    brain_documents: brainDocuments,
    harness_package: harnessPackage,
  };
  const checksum = crypto.createHash('sha256').update(JSON.stringify(sections)).digest('hex');
  return {
    format: CUSTODY_FORMAT,
    format_version: CUSTODY_FORMAT_VERSION,
    exported_at: new Date().toISOString(),
    manifest: {
      workspace_id: ws,
      workspace_name: wsRow.name,
      exported_by_user_id: actor.user_id ?? actor.userId ?? null,
      sections: {
        projects: projects.length,
        jobs: jobs.length,
        books: { accounts: books.accounts.length, entries: books.summary.entries, lines: books.summary.lines, debit_cents: books.summary.debit_cents, credit_cents: books.summary.credit_cents },
        brain_documents: brainDocuments.length,
      },
      harness_package_included: !!harnessPackage,
      harness_package_note: harnessPackageNote,
      checksum_sha256: checksum,
    },
    ...sections,
  };
}
