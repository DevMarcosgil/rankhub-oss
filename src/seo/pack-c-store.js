// Pack C persistence layer — the database side of the AI SEO routes
// (tables from migrations 670 pack_c_aiseo_baselines / pack_c_query_fanout_maps,
// 671 pack_c_gbp_ai_audits / pack_c_mention_graph / pack_c_entity_home_base,
// 672 pack_c_indexnow_queue / pack_c_optimizer_queue_v2).
// The engine stays a pure builder; this is the only Pack C module that talks
// to the database. Every query is scoped by workspace_id + project_id.
// Implements the same async store surface as the in-memory factory in
// mount-pack-c.js; insert methods return the row with its assigned id.

import { q, one } from '../db.js';

function baselineRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    projectId: Number(row.project_id),
    categorySlug: String(row.category_slug || ''),
    ideaCode: row.idea_code ?? null,
    metricName: String(row.metric_name || ''),
    metricValue: row.metric_value == null ? null : Number(row.metric_value),
    sourceLabel: String(row.source_label || '')
  };
}

export function createMariaDBPackCStore() {
  return {
    async insertBaseline(row) {
      const res = await q(
        `INSERT INTO pack_c_aiseo_baselines
           (workspace_id, project_id, category_slug, idea_code, metric_name, metric_value, source_label)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.categorySlug, row.ideaCode ?? null,
         row.metricName, row.metricValue ?? null, row.sourceLabel]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async findBaseline(workspaceId, projectId, id) {
      const row = await one(
        'SELECT * FROM pack_c_aiseo_baselines WHERE workspace_id = ? AND project_id = ? AND id = ?',
        [Number(workspaceId), Number(projectId), Number(id)]
      );
      return baselineRow(row);
    },

    async insertFanout(row) {
      const res = await q(
        `INSERT INTO pack_c_query_fanout_maps
           (workspace_id, project_id, baseline_id, seed_query, ai_engine, sub_queries_json, covered_urls_json, gap_queries_json, source_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.baselineId, row.seedQuery, row.aiEngine,
         JSON.stringify(row.subQueries || []), JSON.stringify(row.coveredUrls || []),
         JSON.stringify(row.gapQueries || []), row.sourceLabel]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertGbpAudit(row) {
      const res = await q(
        `INSERT INTO pack_c_gbp_ai_audits
           (workspace_id, project_id, baseline_id, completeness_score, missing_fields_json, draft_fixes_json, source_label, publish_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.baselineId, row.completenessScore ?? null,
         JSON.stringify(row.missingFields || []), JSON.stringify(row.draftFixes || []),
         row.sourceLabel, row.publishStatus || 'draft_only']
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertMention(row) {
      const res = await q(
        `INSERT INTO pack_c_mention_graph
           (workspace_id, project_id, baseline_id, source_domain, source_url, mention_type, citation_tier, context_snippet, source_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.baselineId, row.sourceDomain, row.sourceUrl ?? null,
         row.mentionType || 'brand_mention', row.citationTier || 'tier_2',
         row.contextSnippet ?? null, row.sourceLabel]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertEntityHome(row) {
      // pack_c_entity_home_base carries a UNIQUE key on (workspace_id, project_id):
      // one entity home base per project, so a repeat save updates it in place.
      const res = await q(
        `INSERT INTO pack_c_entity_home_base
           (workspace_id, project_id, baseline_id, canonical_url, entity_name, entity_type, same_as_urls_json, schema_jsonld, source_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           baseline_id = VALUES(baseline_id),
           canonical_url = VALUES(canonical_url),
           entity_name = VALUES(entity_name),
           entity_type = VALUES(entity_type),
           same_as_urls_json = VALUES(same_as_urls_json),
           schema_jsonld = VALUES(schema_jsonld),
           source_label = VALUES(source_label),
           id = LAST_INSERT_ID(id)`,
        [row.workspaceId, row.projectId, row.baselineId, row.canonicalUrl, row.entityName,
         row.entityType || 'LocalBusiness', JSON.stringify(row.sameAsUrls || []),
         JSON.stringify(row.schemaJsonLd || {}), row.sourceLabel]
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertIndexNow(row) {
      const res = await q(
        `INSERT INTO pack_c_indexnow_queue
           (workspace_id, project_id, target_url, change_reason, status)
         VALUES (?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.targetUrl,
         row.changeReason || 'content_update', row.status || 'queued_dark']
      );
      return { ...row, id: Number(res.insertId) };
    },

    async insertOptimizerItem(row) {
      const res = await q(
        `INSERT INTO pack_c_optimizer_queue_v2
           (workspace_id, project_id, baseline_id, category_slug, idea_code, target_url, target_engines_json, recommended_action, source_label, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.workspaceId, row.projectId, row.baselineId, row.categorySlug, row.ideaCode ?? null,
         row.targetUrl ?? null, JSON.stringify(row.targetEngines || []),
         row.recommendedAction, row.sourceLabel, row.status || 'draft']
      );
      return { ...row, id: Number(res.insertId) };
    }
  };
}
