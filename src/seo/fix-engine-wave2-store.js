/**
 * MariaDB Persistence Store for RankHub SEO Fix Engine Wave 2.
 *
 * Covers tables created by migrations/718_seo_fix_engine_wave2.sql:
 * - seo_site_connections
 * - seo_job_flywheel_drafts
 * - seo_verification_runs
 *
 * Every query is strictly parameterized and scoped by (workspace_id, project_id).
 */

function requireScope(workspaceId, projectId) {
  const ws = Number(workspaceId || 0);
  const proj = Number(projectId || 0);
  if (!ws || !proj) {
    const err = new Error('project_required');
    err.statusCode = 400;
    throw err;
  }
  return { workspace_id: ws, project_id: proj };
}

function safeJsonParse(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

export function createSeoFixEngineWave2Store(db) {
  async function exec(sql, params = []) {
    if (!db || typeof db.query !== 'function') {
      throw new Error('db_not_configured');
    }
    const result = await db.query(sql, params);
    return Array.isArray(result) && result.length >= 1 && (Array.isArray(result[0]) || (result[0] && typeof result[0] === 'object' && 'insertId' in result[0])) ? result[0] : result;
  }

  async function upsertSiteConnection({
    workspace_id,
    project_id,
    adapter_type = 'wordpress_rest',
    site_url,
    auth_ref = null,
    push_enabled = 0,
    rollback_enabled = 1,
    config = null,
  }) {
    const scope = requireScope(workspace_id, project_id);
    const cleanUrl = String(site_url || '').trim().replace(/\/+$/, '');
    if (!cleanUrl) {
      const err = new Error('site_url_required');
      err.statusCode = 400;
      throw err;
    }

    const sql = `
      INSERT INTO seo_site_connections
        (workspace_id, project_id, adapter_type, site_url, auth_ref, push_enabled, rollback_enabled, config_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        site_url = VALUES(site_url),
        auth_ref = VALUES(auth_ref),
        push_enabled = VALUES(push_enabled),
        rollback_enabled = VALUES(rollback_enabled),
        config_json = VALUES(config_json),
        updated_at = CURRENT_TIMESTAMP
    `;
    await exec(sql, [
      scope.workspace_id,
      scope.project_id,
      String(adapter_type || 'wordpress_rest'),
      cleanUrl,
      auth_ref ? String(auth_ref) : null,
      Number(push_enabled) === 1 ? 1 : 0,
      Number(rollback_enabled) === 0 ? 0 : 1,
      config ? JSON.stringify(config) : null,
    ]);
    return getSiteConnection({ ...scope, adapter_type });
  }

  async function getSiteConnection({ workspace_id, project_id, adapter_type = 'wordpress_rest' }) {
    const scope = requireScope(workspace_id, project_id);
    const rows = await exec(
      `SELECT id, workspace_id, project_id, adapter_type, site_url, auth_ref,
              push_enabled, rollback_enabled, config_json, last_tested_at, last_status, last_error,
              created_at, updated_at
         FROM seo_site_connections
        WHERE workspace_id = ? AND project_id = ? AND adapter_type = ?
        LIMIT 1`,
      [scope.workspace_id, scope.project_id, String(adapter_type || 'wordpress_rest')],
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return null;
    return {
      ...row,
      config: safeJsonParse(row.config_json, {}),
    };
  }

  async function recordConnectionTest({ workspace_id, project_id, adapter_type = 'wordpress_rest', ok, error = null }) {
    const scope = requireScope(workspace_id, project_id);
    await exec(
      `UPDATE seo_site_connections
          SET last_tested_at = CURRENT_TIMESTAMP,
              last_status = ?,
              last_error = ?
        WHERE workspace_id = ? AND project_id = ? AND adapter_type = ?`,
      [ok ? 'connected' : 'error', error ? String(error).slice(0, 500) : null, scope.workspace_id, scope.project_id, String(adapter_type)],
    );
    return { ok: Boolean(ok), last_status: ok ? 'connected' : 'error' };
  }

  async function saveJobFlywheelPack(pack) {
    const scope = requireScope(pack?.workspace_id, pack?.project_id);
    const jobId = Number(pack?.job_id || 0);
    if (!jobId) {
      const err = new Error('job_id_required');
      err.statusCode = 400;
      throw err;
    }

    const saved = [];
    for (const draft of pack.drafts || []) {
      await exec(
        `INSERT INTO seo_job_flywheel_drafts
          (workspace_id, project_id, job_id, draft_type, city, service_slug, title,
           needs_real_photos, photo_ids_json, draft_payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')
         ON DUPLICATE KEY UPDATE
           city = VALUES(city),
           service_slug = VALUES(service_slug),
           title = VALUES(title),
           needs_real_photos = VALUES(needs_real_photos),
           photo_ids_json = VALUES(photo_ids_json),
           draft_payload_json = VALUES(draft_payload_json),
           updated_at = CURRENT_TIMESTAMP`,
        [
          scope.workspace_id,
          scope.project_id,
          jobId,
          String(draft.draft_type || ''),
          String(pack.city || ''),
          String(pack.service_slug || ''),
          String(draft.title || draft.draft_type || '').slice(0, 255),
          draft.needs_real_photos ? 1 : 0,
          JSON.stringify(pack.photo_ids || []),
          JSON.stringify(draft),
        ],
      );
      saved.push(draft.draft_type);
    }
    return { ok: true, job_id: jobId, saved_types: saved };
  }

  async function listJobFlywheelDrafts({ workspace_id, project_id, status = null, limit = 50 }) {
    const scope = requireScope(workspace_id, project_id);
    const params = [scope.workspace_id, scope.project_id];
    let statusClause = '';
    if (status) {
      statusClause = ' AND status = ?';
      params.push(String(status));
    }
    params.push(Math.min(200, Math.max(1, Number(limit) || 50)));

    const rows = await exec(
      `SELECT id, workspace_id, project_id, job_id, draft_type, city, service_slug,
              title, needs_real_photos, photo_ids_json, draft_payload_json, status,
              external_id, external_url, approved_by, approved_at, pushed_at, created_at
         FROM seo_job_flywheel_drafts
        WHERE workspace_id = ? AND project_id = ?${statusClause}
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
      params,
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      ...r,
      needs_real_photos: Number(r.needs_real_photos) === 1,
      photo_ids: safeJsonParse(r.photo_ids_json, []),
      draft_payload: safeJsonParse(r.draft_payload_json, {}),
    }));
  }

  async function approveFlywheelDraft({ workspace_id, project_id, draft_id, approved_by = null }) {
    const scope = requireScope(workspace_id, project_id);
    const id = Number(draft_id || 0);
    if (!id) {
      const err = new Error('draft_id_required');
      err.statusCode = 400;
      throw err;
    }

    const rows = await exec(
      `SELECT id, draft_type, needs_real_photos, status
         FROM seo_job_flywheel_drafts
        WHERE id = ? AND workspace_id = ? AND project_id = ?
        LIMIT 1`,
      [id, scope.workspace_id, scope.project_id],
    );
    const draft = Array.isArray(rows) ? rows[0] : null;
    if (!draft) {
      const err = new Error('draft_not_found');
      err.statusCode = 404;
      throw err;
    }
    if (draft.draft_type === 'wp_job_log' && Number(draft.needs_real_photos) === 1) {
      const err = new Error('real_photos_required_before_approval');
      err.statusCode = 409;
      throw err;
    }

    await exec(
      `UPDATE seo_job_flywheel_drafts
          SET status = 'approved',
              approved_by = ?,
              approved_at = CURRENT_TIMESTAMP
        WHERE id = ? AND workspace_id = ? AND project_id = ?`,
      [approved_by ? Number(approved_by) : null, id, scope.workspace_id, scope.project_id],
    );
    return { ok: true, id, status: 'approved' };
  }

  async function markFlywheelDraftPushed({ workspace_id, project_id, draft_id, external_id = null, external_url = null }) {
    const scope = requireScope(workspace_id, project_id);
    await exec(
      `UPDATE seo_job_flywheel_drafts
          SET status = 'pushed',
              external_id = ?,
              external_url = ?,
              pushed_at = CURRENT_TIMESTAMP
        WHERE id = ? AND workspace_id = ? AND project_id = ?`,
      [external_id ? String(external_id) : null, external_url ? String(external_url) : null, Number(draft_id), scope.workspace_id, scope.project_id],
    );
    return { ok: true, id: Number(draft_id), status: 'pushed', external_id, external_url };
  }

  async function saveVerificationRun({
    workspace_id,
    project_id,
    plan_id = null,
    target_url,
    overall_status,
    passed_count = 0,
    failed_count = 0,
    checks = [],
    triggered_by = 'human',
  }) {
    const scope = requireScope(workspace_id, project_id);
    const res = await exec(
      `INSERT INTO seo_verification_runs
        (workspace_id, project_id, plan_id, target_url, overall_status, passed_count, failed_count, checks_json, triggered_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        scope.workspace_id,
        scope.project_id,
        plan_id ? Number(plan_id) : null,
        String(target_url || '').slice(0, 512),
        String(overall_status || 'warn'),
        Number(passed_count) || 0,
        Number(failed_count) || 0,
        JSON.stringify(checks),
        String(triggered_by || 'human').slice(0, 32),
      ],
    );
    return {
      ok: true,
      id: res?.insertId ? Number(res.insertId) : null,
      overall_status,
      passed_count: Number(passed_count) || 0,
      failed_count: Number(failed_count) || 0,
    };
  }

  async function listVerificationRuns({ workspace_id, project_id, limit = 25 }) {
    const scope = requireScope(workspace_id, project_id);
    const rows = await exec(
      `SELECT id, workspace_id, project_id, plan_id, target_url, overall_status,
              passed_count, failed_count, checks_json, triggered_by, checked_at
         FROM seo_verification_runs
        WHERE workspace_id = ? AND project_id = ?
        ORDER BY checked_at DESC, id DESC
        LIMIT ?`,
      [scope.workspace_id, scope.project_id, Math.min(100, Math.max(1, Number(limit) || 25))],
    );
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      ...r,
      checks: safeJsonParse(r.checks_json, []),
    }));
  }

  return {
    upsertSiteConnection,
    getSiteConnection,
    recordConnectionTest,
    saveJobFlywheelPack,
    listJobFlywheelDrafts,
    approveFlywheelDraft,
    markFlywheelDraftPushed,
    saveVerificationRun,
    listVerificationRuns,
  };
}
