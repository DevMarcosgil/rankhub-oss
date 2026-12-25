/**
 * Pack B — MariaDB store (migrations 660–662)
 *
 * Persistence side of the Future Register lanes, following the Pack D store
 * pattern (src/launch/pack-d-store.js): this is the only Pack B module that
 * talks to the database, and every query is scoped by workspace_id +
 * project_id. mount-pack-b.js calls the async methods below; the in-memory
 * store in mount-pack-b.js implements the same surface for tests.
 *
 * Ids come from the tables' AUTO_INCREMENT — there is no nextId() here.
 * POST-route methods return the row shaped exactly as the engine built it
 * (plus the new id), so route response bodies are unchanged; only the
 * Firecrawl GET reads a row back, via findFirecrawlJob.
 */

import { q, one } from '../db.js';

function parseJsonCol(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

export function registerItemRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    registerRowId: String(row.register_row_id || ''),
    lane: String(row.lane || ''),
    featureTitle: String(row.feature_title || ''),
    rawStatus: String(row.raw_status || ''),
    statusBucket: String(row.status_bucket || ''),
    isParked: Boolean(row.is_parked),
    buildable: String(row.status_bucket || '') === 'missing_buildable'
  };
}

export function firecrawlJobRow(row) {
  if (!row) return null;
  const status = String(row.status || 'queued_dark');
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    jobMode: String(row.job_mode || 'scrape'),
    targetUrl: String(row.target_url || ''),
    extractSchema: parseJsonCol(row.extract_schema_json),
    status,
    // The engine marks a job 'ready_to_run' only when the live flag was on
    // at queue time; every other persisted state is the dark queue.
    liveCrawlEnabled: status === 'ready_to_run'
  };
}

export function createMariaDBPackBStore({ query = q, one: oneRow = one } = {}) {
  return {
    // Idempotent re-import: the (workspace_id, project_id, register_row_id)
    // unique key updates the existing row in place instead of duplicating
    // it (same precedent as Pack D's learn-catalog upsert). LAST_INSERT_ID
    // keeps insertId meaningful on the update path.
    async addRegisterItem(scope, item) {
      const res = await query(
        `INSERT INTO pack_b_future_register_items
           (workspace_id, project_id, register_row_id, lane, feature_title, raw_status, status_bucket, is_parked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           id = LAST_INSERT_ID(id),
           lane = VALUES(lane),
           feature_title = VALUES(feature_title),
           raw_status = VALUES(raw_status),
           status_bucket = VALUES(status_bucket),
           is_parked = VALUES(is_parked)`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(item.registerRowId || ''),
          String(item.lane || ''),
          String(item.featureTitle || ''),
          String(item.rawStatus || ''),
          String(item.statusBucket || ''),
          item.isParked ? 1 : 0
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        ...item
      };
    },

    async addFirecrawlJob(scope, queued) {
      const res = await query(
        `INSERT INTO pack_b_firecrawl_jobs
           (workspace_id, project_id, job_mode, target_url, extract_schema_json, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(queued.jobMode || 'scrape'),
          String(queued.targetUrl || ''),
          queued.extractSchema ? JSON.stringify(queued.extractSchema) : null,
          String(queued.status || 'queued_dark')
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        ...queued
      };
    },

    async findFirecrawlJob(scope, id) {
      const row = await oneRow(
        `SELECT * FROM pack_b_firecrawl_jobs
          WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        [Number(id), Number(scope.workspaceId), Number(scope.projectId)]
      );
      return firecrawlJobRow(row);
    },

    async addBluebeamSet(scope, merged, setName) {
      const res = await query(
        `INSERT INTO pack_b_bluebeam_sets
           (workspace_id, project_id, set_name, revision_label, sheets_json, status)
         VALUES (?, ?, ?, ?, ?, 'draft')`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(setName || 'Plan Set'),
          String(merged.revisionLabel || 'Rev 0'),
          JSON.stringify(merged.sheets || [])
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        setName: String(setName || 'Plan Set'),
        ...merged
      };
    },

    async addChecklist(scope, built) {
      const res = await query(
        `INSERT INTO pack_b_companycam_checklists
           (workspace_id, project_id, title, items_json, before_after_pairs_json, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(built.title || ''),
          JSON.stringify(built.items || []),
          JSON.stringify(built.beforeAfterPairs || []),
          String(built.status || 'draft')
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        ...built
      };
    },

    async addSemrushAudit(scope, report) {
      const res = await query(
        `INSERT INTO pack_b_semrush_audits
           (workspace_id, project_id, audit_kind, domain_primary, competitor_domains_json, source_provider, provider_limit_note, findings_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(report.auditKind || 'keyword_gap'),
          String(report.domainPrimary || ''),
          JSON.stringify(report.competitorDomains || []),
          String(report.sourceProvider || 'dataforseo'),
          String(report.providerLimitNote || ''),
          JSON.stringify(report.missingKeywords || [])
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        ...report
      };
    },

    async addExtension(scope, built) {
      const res = await query(
        `INSERT INTO pack_b_roofr_jobber_extensions
           (workspace_id, project_id, lane, extension_kind, title, unit_price_cents, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(scope.workspaceId),
          Number(scope.projectId),
          String(built.lane || ''),
          String(built.extensionKind || ''),
          String(built.title || ''),
          built.unitPriceCents === null || built.unitPriceCents === undefined ? null : Number(built.unitPriceCents),
          JSON.stringify(built.payload || {}),
          String(built.status || 'draft')
        ]
      );
      return {
        id: Number(res.insertId),
        workspaceId: Number(scope.workspaceId),
        projectId: Number(scope.projectId),
        ...built
      };
    }
  };
}
