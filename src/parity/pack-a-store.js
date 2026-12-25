// Pack A persistence layer — the MariaDB side of the parity routes
// (tables from migrations 650–653: pack_a_takeoff_documents / _scales /
// _markups, pack_a_client_hub_tokens, pack_a_jn_financial_summaries,
// pack_a_cotality_scopes, pack_a_crm_surfaces, pack_a_seo_reports,
// pack_a_gbp_sync_records, pack_a_roofr_assets). Implements the same async
// store surface as createInMemoryPackAStore in mount-pack-a.js; the engines
// stay pure. Every query is scoped by workspace_id + project_id.
// Insert methods return the caller's row object with the database id
// attached, so route response shapes are identical to the in-memory store;
// only the document read paths rebuild rows from columns.

import { q, one } from '../db.js';

function parseJsonCol(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function numOrNull(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function jsonOrNull(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

// ---------- Bluebeam takeoff (migration 650) ----------

export function takeoffDocumentRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    jobId: row.job_id == null ? null : Number(row.job_id),
    title: String(row.title || ''),
    docKind: String(row.doc_kind || 'pdf'),
    pageCount: Number(row.page_count || 1),
    layers: parseJsonCol(row.layers_json) || ['Default']
  };
}

export function takeoffScaleRow(row) {
  if (!row) return null;
  const scale = {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    documentId: Number(row.document_id),
    calibrationMode: String(row.calibration_mode || 'typed'),
    unit: String(row.unit || 'ft'),
    pixelsPerUnit: Number(row.pixels_per_unit || 0),
    pageStart: Number(row.page_start || 1),
    pageEnd: Number(row.page_end || 1),
    viewportName: row.viewport_name ?? null,
    viewportBounds: parseJsonCol(row.viewport_bounds_json)
  };
  if (row.typed_scale_label != null) scale.typedScaleLabel = String(row.typed_scale_label);
  const pointA = parseJsonCol(row.point_a_json);
  const pointB = parseJsonCol(row.point_b_json);
  if (pointA) scale.pointA = pointA;
  if (pointB) scale.pointB = pointB;
  const known = numOrNull(row.known_distance);
  if (known !== null) scale.knownDistance = known;
  return scale;
}

export function takeoffMarkupRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    documentId: Number(row.document_id),
    pageNumber: Number(row.page_number || 1),
    layerName: row.layer_name ?? null,
    markupType: String(row.markup_type || 'polygon'),
    subject: String(row.subject || ''),
    label: row.label ?? null,
    unit: row.unit ?? null,
    measuredValue: numOrNull(row.measured_value),
    slopedValue: numOrNull(row.sloped_value),
    countValue: row.count_value == null ? null : Number(row.count_value),
    statusValue: String(row.status_value || 'open'),
    isDeleted: Boolean(row.is_deleted)
  };
}

export function createMariaDBPackAStore() {
  return {
    async insertTakeoffDocument(doc) {
      const res = await q(
        `INSERT INTO pack_a_takeoff_documents (workspace_id, project_id, job_id, title, doc_kind, page_count, layers_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [doc.workspaceId, doc.projectId, doc.jobId ?? null, doc.title, doc.docKind, doc.pageCount, jsonOrNull(doc.layers)]
      );
      return { ...doc, id: Number(res.insertId) };
    },

    async getTakeoffDocument(scope, id) {
      const row = await one(
        'SELECT * FROM pack_a_takeoff_documents WHERE id = ? AND workspace_id = ? AND project_id = ?',
        [id, scope.workspaceId, scope.projectId]
      );
      return takeoffDocumentRow(row);
    },

    async insertTakeoffScale(scale) {
      const res = await q(
        `INSERT INTO pack_a_takeoff_scales
           (workspace_id, project_id, document_id, page_start, page_end, viewport_name, viewport_bounds_json,
            calibration_mode, unit, pixels_per_unit, typed_scale_label, point_a_json, point_b_json, known_distance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          scale.workspaceId, scale.projectId, scale.documentId,
          scale.pageStart || 1, scale.pageEnd || 1,
          scale.viewportName ?? null, jsonOrNull(scale.viewportBounds),
          scale.calibrationMode || 'typed', scale.unit || 'ft', scale.pixelsPerUnit,
          scale.typedScaleLabel ?? null, jsonOrNull(scale.pointA), jsonOrNull(scale.pointB),
          scale.knownDistance ?? null
        ]
      );
      return { ...scale, id: Number(res.insertId) };
    },

    async listTakeoffScales(scope, documentId) {
      const rows = await q(
        `SELECT * FROM pack_a_takeoff_scales
         WHERE document_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id ASC`,
        [documentId, scope.workspaceId, scope.projectId]
      );
      return rows.map(takeoffScaleRow);
    },

    async insertTakeoffMarkup(markup) {
      const res = await q(
        `INSERT INTO pack_a_takeoff_markups
           (workspace_id, project_id, document_id, page_number, layer_name, markup_type, subject, label, unit,
            measured_value, sloped_value, count_value, geometry_json, status_value, is_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          markup.workspaceId, markup.projectId, markup.documentId, markup.pageNumber,
          markup.layerName ?? null, markup.markupType, markup.subject, markup.label ?? null, markup.unit ?? null,
          markup.measuredValue ?? null, markup.slopedValue ?? null, markup.countValue ?? null,
          '{}', markup.statusValue || 'open', markup.isDeleted ? 1 : 0
        ]
      );
      return { ...markup, id: Number(res.insertId) };
    },

    async listTakeoffMarkups(scope, documentId) {
      const rows = await q(
        `SELECT * FROM pack_a_takeoff_markups
         WHERE document_id = ? AND workspace_id = ? AND project_id = ? AND is_deleted = 0 ORDER BY id ASC`,
        [documentId, scope.workspaceId, scope.projectId]
      );
      return rows.map(takeoffMarkupRow);
    },

    // ---------- Jobber lane (migration 651) ----------

    async insertClientHubToken(record) {
      const res = await q(
        `INSERT INTO pack_a_client_hub_tokens (workspace_id, project_id, customer_id, token_hash, scope_json)
         VALUES (?, ?, ?, ?, ?)`,
        [record.workspaceId, record.projectId, record.customerId, record.tokenHash, jsonOrNull(record.scope)]
      );
      return { ...record, id: Number(res.insertId) };
    },

    // ---------- GHL / JobNimbus / Cotality (migration 652) ----------

    async insertFinancialSummary(row) {
      // pack_a_jn_financial_summaries is unique per (workspace, project, job):
      // a repeat summary for the same job updates it in place.
      const res = await q(
        `INSERT INTO pack_a_jn_financial_summaries
           (workspace_id, project_id, job_id, estimate_total_cents, approved_total_cents,
            invoiced_total_cents, collected_total_cents, cost_total_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           estimate_total_cents = VALUES(estimate_total_cents),
           approved_total_cents = VALUES(approved_total_cents),
           invoiced_total_cents = VALUES(invoiced_total_cents),
           collected_total_cents = VALUES(collected_total_cents),
           cost_total_cents = VALUES(cost_total_cents),
           id = LAST_INSERT_ID(id)`,
        [
          row.workspaceId, row.projectId, row.jobId,
          row.estimateTotalCents ?? null, row.approvedTotalCents ?? null,
          row.invoicedTotalCents ?? null, row.collectedTotalCents ?? null, row.costTotalCents ?? null
        ]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertCotalityScope(row) {
      const res = await q(
        `INSERT INTO pack_a_cotality_scopes
           (workspace_id, project_id, job_id, section_code, part_number, title, line_items_json,
            subtotal_cents, tax_cents, total_cents)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.workspaceId, row.projectId, null, row.sectionCode, row.partNumber, row.title,
          jsonOrNull(row.lineItems), row.subtotalCents ?? null, row.taxCents ?? null, row.totalCents ?? null
        ]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertCrmSurface(row) {
      const res = await q(
        `INSERT INTO pack_a_crm_surfaces (workspace_id, project_id, lane, surface_type, title, status, send_enabled, config_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.lane, row.surfaceType, row.title, row.status || 'draft', row.sendEnabled ? 1 : 0, jsonOrNull(row.config) || '{}']
      );
      return { ...row, id: Number(res.insertId) };
    },

    // ---------- Semrush / CompanyCam / Roofr (migration 653) ----------

    async insertSeoReport(row) {
      const res = await q(
        `INSERT INTO pack_a_seo_reports
           (workspace_id, project_id, report_kind, target_scope, target_value, source_provider, provider_limit_note, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.workspaceId, row.projectId, row.reportKind, row.targetScope || 'domain', row.targetValue || '',
          row.sourceProvider || 'dataforseo', row.providerLimitNote ?? null, jsonOrNull(row.metrics) || '{}'
        ]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertGbpSyncRecord(row, profiles = {}) {
      const res = await q(
        `INSERT INTO pack_a_gbp_sync_records
           (workspace_id, project_id, record_kind, local_state_json, remote_state_json, conflict_fields_json, resolution_status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          row.workspaceId, row.projectId, 'gbp_sync_check',
          jsonOrNull(profiles.localProfile), jsonOrNull(profiles.remoteProfile),
          jsonOrNull(row.conflicts), 'draft'
        ]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertRoofrAsset(row) {
      const res = await q(
        `INSERT INTO pack_a_roofr_assets (workspace_id, project_id, job_id, asset_kind, title, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, null, row.assetKind, row.title, jsonOrNull(row.payload) || '{}', row.status || 'draft']
      );
      return { ...row, id: Number(res.insertId) };
    }
  };
}
