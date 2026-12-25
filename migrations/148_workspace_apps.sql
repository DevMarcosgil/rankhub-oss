-- 148_workspace_apps.sql (program P1 entitlements, 2026-10-07): which of the five apps (seo, crm, field, concierge,
-- books) a workspace has switched on. Spec: docs/superpowers/specs/2026-10-07-platform-apps-verticals-design.md
-- (Decisions 1 and 6, Data model "Migration 148"). Read by src/entitlements.js only; written by billing
-- (src/billing.js), signup (src/auth.js createWorkspaceWithOwner) and an internal workspace's owner (/settings/apps).
-- resumable
-- workspace_apps.status   active | canceled | past_due
-- workspace_apps.source   billing | internal | legacy | owner
-- billing_subscriptions.apps  JSON list of the app keys that subscription carries (NULL = plan bundle)
-- Data: every existing workspace gets seo, crm, field as active/legacy (the three apps everyone sees today,
-- src/ia.js APPS); plan = 'internal' workspaces get all five as internal. INSERT IGNORE, so a replay is a no-op.
-- No CHARACTER SET / COLLATE here (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS workspace_apps (
  workspace_id INT NOT NULL,
  app VARCHAR(16) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  source VARCHAR(12) NOT NULL DEFAULT 'billing',
  provider VARCHAR(32) NULL,
  subscription_id VARCHAR(191) NULL,
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ends_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, app)
);
ALTER TABLE billing_subscriptions ADD COLUMN apps JSON NULL;
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'seo', 'active', 'legacy' FROM workspaces;
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'crm', 'active', 'legacy' FROM workspaces;
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'field', 'active', 'legacy' FROM workspaces;
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'concierge', 'active', 'internal' FROM workspaces WHERE plan = 'internal';
INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'books', 'active', 'internal' FROM workspaces WHERE plan = 'internal';
UPDATE workspace_apps a JOIN workspaces w ON w.id = a.workspace_id SET a.source = 'internal' WHERE w.plan = 'internal' AND a.source = 'legacy';
