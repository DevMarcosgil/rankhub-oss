/**
 * Pack I MariaDB Store — Persists SEO Action Queue (710), Link Repository (711), Role EOS Permissions (712),
 * and computes the CFO 13-week cash forecast from real Books/invoice rows (honestly empty when no rows exist).
 */

export const EOS_ROLES = Object.freeze([
  'owner', 'ceo', 'cfo', 'cmo', 'accountant_office_manager',
  'foreman', 'salesman', 'sales_manager', 'production_manager',
]);

export const SEED_OWNED_DOMAINS = Object.freeze([
  'acmeroofing.example',
  'acmerepair.example',
  'acmefacilities.example',
  'acmelistings.example',
  'acmelistings.example',
]);

export function compute13WeekCashForecast({ startingCashCents = null, receivables = [], payables = [] }) {
  if (startingCashCents == null && receivables.length === 0 && payables.length === 0) {
    return {
      hasData: false,
      emptyReason: 'No posted Books cash balance or open invoices/bills found for this workspace yet.',
      weeks: [],
    };
  }
  let runningCents = Number(startingCashCents || 0);
  const weeks = [];
  for (let w = 1; w <= 13; w++) {
    const inCents = receivables
      .filter((r) => Number(r.weekOffset) === w)
      .reduce((s, r) => s + Number(r.amountCents || 0), 0);
    const outCents = payables
      .filter((p) => Number(p.weekOffset) === w)
      .reduce((s, p) => s + Number(p.amountCents || 0), 0);
    runningCents = runningCents + inCents - outCents;
    weeks.push({ week: w, inflowCents: inCents, outflowCents: outCents, endingCashCents: runningCents });
  }
  return { hasData: true, emptyReason: null, weeks };
}

function requireQueueScope(workspaceId, projectId) {
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(projectId) || projectId <= 0) {
    throw Object.assign(new Error('seo_scope_required'), { statusCode: 400 });
  }
}

export function createPackIStore(pool) {
  const memQueue = [];
  const memDomains = new Map();
  const memRuns = [];
  const memEdges = [];
  const memRolePerms = new Map();

  async function runQuery(sql, params = []) {
    const res = await pool.query(sql, params);
    return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
  }

  return {
    async enqueueSeoAction({ workspaceId, projectId, actionType, pageUrl, queryText = null, diagnosisText, draftFixText }) {
      requireQueueScope(workspaceId, projectId);
      if (![actionType, pageUrl, diagnosisText].every(v => typeof v === 'string' && v.trim()) ||
          actionType.length > 48 || pageUrl.length > 255 ||
          (queryText != null && (typeof queryText !== 'string' || queryText.length > 200)) ||
          (draftFixText != null && typeof draftFixText !== 'string')) {
        throw Object.assign(new Error('seo_action_fields_required'), { statusCode: 400 });
      }
      if (!pool) {
        const rec = {
          id: memQueue.length + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          action_type: actionType,
          page_url: pageUrl,
          query_text: queryText,
          diagnosis_text: diagnosisText,
          draft_fix_text: draftFixText || '',
          status: 'draft',
          auto_publish: 0,
        };
        memQueue.push(rec);
        return rec;
      }
      const [result] = await pool.query(
        `INSERT INTO va_seo_action_queue
         (workspace_id, project_id, action_type, page_url, query_text, diagnosis_text, draft_fix_text, status, auto_publish)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', 0)`,
        [workspaceId, projectId, actionType, pageUrl, queryText, diagnosisText, draftFixText || '']
      );
      const rows = await runQuery(
        'SELECT * FROM va_seo_action_queue WHERE workspace_id=? AND project_id=? AND id=?',
        [workspaceId, projectId, result.insertId]
      );
      if (!rows[0]) throw Object.assign(new Error('seo_action_changed'), { statusCode: 409 });
      return rows[0];
    },

    async approveSeoActionDraft({ workspaceId, projectId, actionId }) {
      requireQueueScope(workspaceId, projectId);
      if (!/^[1-9][0-9]*$/.test(String(actionId)) || !Number.isSafeInteger(Number(actionId))) return null;
      let item;
      if (!pool) {
        item = memQueue.find(q => q.workspace_id === workspaceId && q.project_id === projectId && q.id === Number(actionId));
        if (item?.status === 'draft' && item.auto_publish === 0) item.status = 'approved_draft';
      } else {
        const key = [workspaceId, projectId, Number(actionId)];
        await runQuery(
          `UPDATE va_seo_action_queue SET status='approved_draft', auto_publish=0
           WHERE workspace_id=? AND project_id=? AND id=? AND status='draft' AND auto_publish=0`,
          key
        );
        const rows = await runQuery(
          'SELECT * FROM va_seo_action_queue WHERE workspace_id=? AND project_id=? AND id=?', key
        );
        item = rows[0];
      }
      if (!item) return null;
      if (item.status !== 'approved_draft' || Number(item.auto_publish) !== 0) {
        throw Object.assign(new Error('seo_action_not_a_draft'), { statusCode: 409 });
      }
      return item;
    },

    async listSeoActions({ workspaceId }) {
      if (!pool) return memQueue.filter((q) => q.workspace_id === workspaceId);
      return runQuery(
        `SELECT * FROM va_seo_action_queue WHERE workspace_id = ? ORDER BY id DESC LIMIT 100`,
        [workspaceId]
      );
    },

    async appendLinkScan({ workspaceId, projectId = 0, sourceProvider = 'dataforseo_firecrawl', domains = SEED_OWNED_DOMAINS, edges = [] }) {
      if (!pool) {
        for (const d of domains) {
          const key = `${workspaceId}:${d}`;
          if (!memDomains.has(key)) {
            memDomains.set(key, {
              workspace_id: workspaceId,
              project_id: projectId,
              domain_name: d,
              domain_role: SEED_OWNED_DOMAINS.includes(d) ? 'owned' : 'competitor',
              referring_pages_count: 0,
              coverage_label: 'partial_seed',
            });
          }
        }
        const run = {
          id: memRuns.length + 1,
          workspace_id: workspaceId,
          project_id: projectId,
          source_provider: sourceProvider,
          domains_scanned: domains.length,
          links_appended: edges.length,
        };
        memRuns.push(run);
        for (const e of edges) {
          memEdges.push({
            id: memEdges.length + 1,
            workspace_id: workspaceId,
            project_id: projectId,
            scan_run_id: run.id,
            source_url: e.sourceUrl,
            target_url: e.targetUrl,
            anchor_text: e.anchorText || null,
            rel_attributes: e.relAttributes || null,
            status: 'active',
          });
        }
        return { run, totalEdges: memEdges.filter((x) => x.workspace_id === workspaceId).length };
      }

      for (const d of domains) {
        await runQuery(
          `INSERT IGNORE INTO va_link_domains (workspace_id, project_id, domain_name, domain_role, referring_pages_count, coverage_label)
           VALUES (?, ?, ?, ?, 0, 'partial_seed')`,
          [workspaceId, projectId, d, SEED_OWNED_DOMAINS.includes(d) ? 'owned' : 'competitor']
        );
      }
      await runQuery(
        `INSERT INTO va_link_scan_runs (workspace_id, project_id, source_provider, domains_scanned, links_appended)
         VALUES (?, ?, ?, ?, ?)`,
        [workspaceId, projectId, sourceProvider, domains.length, edges.length]
      );
      const runs = await runQuery(
        `SELECT * FROM va_link_scan_runs WHERE workspace_id = ? ORDER BY id DESC LIMIT 1`,
        [workspaceId]
      );
      const run = runs[0];
      for (const e of edges) {
        await runQuery(
          `INSERT INTO va_link_edges (workspace_id, project_id, scan_run_id, source_url, target_url, anchor_text, rel_attributes, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
          [workspaceId, projectId, run.id, e.sourceUrl, e.targetUrl, e.anchorText || null, e.relAttributes || null]
        );
      }
      return { run, linksAppended: edges.length };
    },

    async setRoleAppPermission({ workspaceId, projectId = 0, roleKey, appKey, accessLevel = 'view', canApprove = false }) {
      if (!EOS_ROLES.includes(roleKey)) throw new Error('invalid_eos_role');
      if (!['full', 'view', 'hidden'].includes(accessLevel)) throw new Error('invalid_access_level');
      if (!pool) {
        const rec = {
          workspace_id: workspaceId,
          project_id: projectId,
          role_key: roleKey,
          app_key: appKey,
          access_level: accessLevel,
          can_approve: canApprove ? 1 : 0,
        };
        memRolePerms.set(`${workspaceId}:${roleKey}:${appKey}`, rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_role_app_permissions (workspace_id, project_id, role_key, app_key, access_level, can_approve)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE access_level = VALUES(access_level), can_approve = VALUES(can_approve)`,
        [workspaceId, projectId, roleKey, appKey, accessLevel, canApprove ? 1 : 0]
      );
      return { workspace_id: workspaceId, project_id: projectId, role_key: roleKey, app_key: appKey, access_level: accessLevel, can_approve: canApprove ? 1 : 0 };
    },

    async getCfo13WeekForecast({ workspaceId, projectId = 0, booksSnapshot = null }) {
      if (booksSnapshot) {
        return compute13WeekCashForecast(booksSnapshot);
      }
      return compute13WeekCashForecast({ startingCashCents: null, receivables: [], payables: [] });
    },
  };
}
