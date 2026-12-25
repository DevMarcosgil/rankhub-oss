/**
 * Pack G MariaDB Store — two-key facility pages and issue reports (700).
 */
import crypto from 'node:crypto';

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function requireScope(workspaceId, projectId) {
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0 || !Number.isSafeInteger(projectId) || projectId <= 0) {
    fail(400, 'facility_scope_required');
  }
}

export function hashFacilityKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

export function resolveFacilityAccessRole(pageRow, presentedKey) {
  if (!pageRow || typeof presentedKey !== 'string' || !presentedKey.trim()) return null;
  if (pageRow.elder_key_hash === pageRow.volunteer_key_hash) return null;
  const presentedHash = hashFacilityKey(presentedKey);
  if (presentedHash === pageRow.elder_key_hash) return 'elder';
  if (presentedHash === pageRow.volunteer_key_hash) return 'volunteer';
  return null;
}

export function filterCardsForRole(cards = [], role, volunteerName = null) {
  if (role === 'elder') {
    return cards.map((c) => ({ ...c, canSeeCosts: true, canSeeHistory: true, canEditBeyondCard: true }));
  }
  if (role !== 'volunteer' || typeof volunteerName !== 'string' || !volunteerName.trim()) return [];
  const name = volunteerName.trim().toLowerCase();
  return cards
    .filter(c => String(c.assignee || '').trim().toLowerCase() === name)
    .map(({ id, title, assignee, frequency, sf_code, due_date, status }) => ({
      id, title, assignee, frequency, sf_code, due_date, status,
      canSeeCosts: false, canSeeHistory: false, canEditBeyondCard: false, mustUseReportIssue: true,
    }));
}

function pageInfo({ id, workspace_id, project_id, facility_slug, building_name, theme_key, created_at }) {
  return {
    id, workspace_id, project_id, facility_slug, building_name, theme_key, created_at,
    subdomain_url: `https://${facility_slug}.verticalagent.app`,
    path_fallback_url: `/facility/p/${facility_slug}`,
  };
}

export function createPackGStore(pool) {
  const memPages = new Map();
  const memIssues = [];

  return {
    async createOrUpdateFacilityPage({ workspaceId, projectId, facilitySlug, buildingName, elderKey, volunteerKey }) {
      requireScope(workspaceId, projectId);
      if (![facilitySlug, buildingName, elderKey, volunteerKey].every(v => typeof v === 'string' && v.trim())) {
        fail(400, 'facility_fields_required');
      }
      const slug = facilitySlug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) || buildingName.length > 160) fail(400, 'invalid_facility_page');
      if (elderKey.trim() === volunteerKey.trim()) fail(400, 'distinct_facility_keys_required');
      const elderHash = hashFacilityKey(elderKey);
      const volunteerHash = hashFacilityKey(volunteerKey);
      if (!pool) {
        const previous = memPages.get(slug);
        if (previous && (previous.workspace_id !== workspaceId || previous.project_id !== projectId)) fail(409, 'facility_slug_unavailable');
        const rec = {
          id: previous?.id ?? memPages.size + 1,
          workspace_id: workspaceId, project_id: projectId,
          facility_slug: slug, building_name: buildingName,
          elder_key_hash: elderHash, volunteer_key_hash: volunteerHash, theme_key: 'draft_c_blue_white',
        };
        memPages.set(slug, rec);
        return pageInfo(rec);
      }

      // Slugs are globally unique. Lock and rotate only a page owned by this project.
      const connection = await pool.getConnection();
      const key = [workspaceId, projectId, slug];
      try {
        await connection.beginTransaction();
        const [existing] = await connection.query(
          'SELECT id FROM va_facility_public_pages WHERE workspace_id=? AND project_id=? AND facility_slug=? FOR UPDATE', key
        );
        if (existing.length) {
          await connection.query(
            `UPDATE va_facility_public_pages SET building_name=?, elder_key_hash=?, volunteer_key_hash=?
             WHERE workspace_id=? AND project_id=? AND facility_slug=?`,
            [buildingName, elderHash, volunteerHash, ...key]
          );
        } else {
          await connection.query(
            `INSERT INTO va_facility_public_pages
             (workspace_id, project_id, facility_slug, building_name, elder_key_hash, volunteer_key_hash, theme_key)
             VALUES (?, ?, ?, ?, ?, ?, 'draft_c_blue_white')`,
            [...key, buildingName, elderHash, volunteerHash]
          );
        }
        const [rows] = await connection.query(
          'SELECT * FROM va_facility_public_pages WHERE workspace_id=? AND project_id=? AND facility_slug=?', key
        );
        if (!rows[0]) fail(409, 'facility_page_changed');
        await connection.commit();
        return pageInfo(rows[0]);
      } catch (err) {
        await connection.rollback();
        if (err.code === 'ER_DUP_ENTRY') fail(409, 'facility_slug_unavailable');
        throw err;
      } finally {
        connection.release();
      }
    },

    async getFacilityBySlug(slug, { workspaceId, projectId } = {}) {
      const clean = String(slug || '').trim().toLowerCase();
      if (!pool && workspaceId == null && projectId == null) return memPages.get(clean) || null;
      requireScope(workspaceId, projectId);
      if (!pool) {
        const page = memPages.get(clean);
        return page?.workspace_id === workspaceId && page.project_id === projectId ? page : null;
      }
      const [rows] = await pool.query(
        'SELECT * FROM va_facility_public_pages WHERE workspace_id=? AND project_id=? AND facility_slug=? LIMIT 1',
        [workspaceId, projectId, clean]
      );
      return rows[0] || null;
    },

    async reportIssue({ workspaceId, projectId, reporterName, notesText, photos = [] }) {
      requireScope(workspaceId, projectId);
      if (typeof reporterName !== 'string' || !reporterName.trim() || reporterName.length > 120 ||
          typeof notesText !== 'string' || !notesText.trim() || !Array.isArray(photos)) fail(400, 'reporter_and_notes_required');
      if (!pool) {
        const rec = {
          id: memIssues.length + 1, workspace_id: workspaceId, project_id: projectId,
          reporter_name: reporterName, notes_text: notesText, photos_json: JSON.stringify(photos),
          created_job_status: 'Needs Bid',
        };
        memIssues.push(rec);
        return rec;
      }
      const [result] = await pool.query(
        `INSERT INTO va_facility_issue_reports (workspace_id, project_id, reporter_name, notes_text, photos_json, created_job_status)
         VALUES (?, ?, ?, ?, ?, 'Needs Bid')`,
        [workspaceId, projectId, reporterName, notesText, JSON.stringify(photos)]
      );
      const [rows] = await pool.query(
        'SELECT * FROM va_facility_issue_reports WHERE workspace_id=? AND project_id=? AND id=?',
        [workspaceId, projectId, result.insertId]
      );
      if (!rows[0]) fail(409, 'facility_issue_changed');
      return rows[0];
    },

    async getPortfolioRollup({ workspaceId, projectId }) {
      requireScope(workspaceId, projectId);
      let buildings, openNeedsBidCount;
      if (!pool) {
        const owned = r => r.workspace_id === workspaceId && r.project_id === projectId;
        buildings = [...memPages.values()].filter(owned).map(pageInfo);
        openNeedsBidCount = memIssues.filter(i => owned(i) && i.created_job_status === 'Needs Bid').length;
      } else {
        const [rows] = await pool.query(
          `SELECT id, workspace_id, project_id, facility_slug, building_name, theme_key, created_at
           FROM va_facility_public_pages WHERE workspace_id=? AND project_id=? ORDER BY building_name ASC`,
          [workspaceId, projectId]
        );
        buildings = rows.map(pageInfo);
        const [counts] = await pool.query(
          `SELECT COUNT(*) AS n FROM va_facility_issue_reports
           WHERE workspace_id=? AND project_id=? AND created_job_status='Needs Bid'`,
          [workspaceId, projectId]
        );
        openNeedsBidCount = Number(counts[0].n);
      }
      // Migration 700 records the project, not a building identifier, on each issue.
      for (const building of buildings) building.open_needs_bid = buildings.length === 1 ? openNeedsBidCount : null;
      return { workspaceId, projectId, buildingCount: buildings.length, openNeedsBidCount, buildings };
    },
  };
}
