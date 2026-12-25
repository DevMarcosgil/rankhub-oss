-- 235_pm_app.sql (Property Management becomes its own app, 2026-10-12): the sixth app key, 'pm', sold on its own.
-- Marcos 2026-10-12 overrides decision 1 of docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md
-- ("property management is the realty vertical's Field pack, not a sixth app"); Option B there is now the design.
-- No new table: workspace_apps (148_workspace_apps.sql) takes any key src/entitlements.js APP_KEYS lists.
-- Number 235: 233 is the last file on main, 234 is Books P7a in flight, no remote branch carries 234 or 235.
-- resumable
-- Data only, every statement INSERT IGNORE on the (workspace_id, app) primary key, so a replay is a no-op:
--   1. a non-internal workspace with properties but no workspace_apps row at all (it reads the legacy fallback today)
--      first gets that legacy bundle as rows, so the pm row of statement 2 does not shrink it to pm alone;
--   2. pm, active, source legacy, for every non-internal workspace with at least one pm_properties row (archived too);
--   3. pm, active, source internal, for every internal workspace that has rows (an internal workspace with none reads
--      PLANS.internal.apps, which lists pm).
-- A workspace that is not internal and has no property gets nothing: LEGACY_APPS stays seo, crm, field.
-- No charset or collation clause (test/schema.collation.test.js). One statement per line (test/pm-app.test.js replays them).
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT w.id, l.app, 'active', 'legacy' FROM workspaces w CROSS JOIN (SELECT 'seo' AS app UNION ALL SELECT 'crm' UNION ALL SELECT 'field') l WHERE w.plan <> 'internal' AND EXISTS (SELECT 1 FROM pm_properties p WHERE p.workspace_id = w.id) AND NOT EXISTS (SELECT 1 FROM workspace_apps a WHERE a.workspace_id = w.id);
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT w.id, 'pm', 'active', 'legacy' FROM workspaces w WHERE w.plan <> 'internal' AND EXISTS (SELECT 1 FROM pm_properties p WHERE p.workspace_id = w.id) AND EXISTS (SELECT 1 FROM workspace_apps a WHERE a.workspace_id = w.id);
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT w.id, 'pm', 'active', 'internal' FROM workspaces w WHERE w.plan = 'internal' AND EXISTS (SELECT 1 FROM workspace_apps a WHERE a.workspace_id = w.id);
