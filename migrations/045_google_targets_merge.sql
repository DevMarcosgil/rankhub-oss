-- 045 (2026-10-02, SaaS integration merge): one design for per-project Google picks.
-- main's 037 stored picks as connectors.config.targets.{projectId} (JSON); the SaaS branch's 043 created
-- google_project_targets and copied only the legacy workspace-level pick to the first project.
-- The table is authoritative from here on (the connector config is sealed by scripts/encrypt-connections.mjs,
-- so SQL can no longer read it). Copy every per-project pick that 037 (or the live app) wrote, overriding
-- 043's first-project fallback, and only for projects that belong to the same workspace.
-- Rows whose config is already sealed have no readable $.targets and are skipped (JSON_EXTRACT -> NULL).
INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url)
SELECT c.workspace_id, p.id,
  NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, CONCAT('$.targets."', p.id, '".propertyId'))), 'null'),
  NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, CONCAT('$.targets."', p.id, '".siteUrl'))), 'null')
FROM connectors c
JOIN projects p ON p.workspace_id = c.workspace_id
WHERE c.kind = 'google' AND c.config IS NOT NULL
  AND JSON_EXTRACT(c.config, CONCAT('$.targets."', p.id, '"')) IS NOT NULL
ON DUPLICATE KEY UPDATE property_id = VALUES(property_id), site_url = VALUES(site_url);
