-- 220_pm_portal_links.sql (realty field RF3, 2026-10-10): token links for the tenant and owner portals.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md (Data model "220_pm_portal_links",
-- Decision 4, routes 17 and 19). The shape is field_portal_links (migrations/129_r12_jobs.sql): made and revoked only,
-- never edited, so no updated_at and no revision. RF3 writes kind 'owner'; 'tenant' arrives with RF5.
-- resumable
-- pm_portal_links.kind          tenant | owner
-- pm_portal_links.lease_id      the tenant portal's lease, 0 = none (an owner link)
-- pm_portal_links.contact_id    the owner contact, 0 = none (a tenant link)
-- pm_portal_links.token         32 hex characters, the whole secret; revoked_at set = 404
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_portal_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  lease_id BIGINT NOT NULL DEFAULT 0,
  contact_id BIGINT NOT NULL DEFAULT 0,
  token CHAR(32) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME(3) NULL,
  UNIQUE KEY uq_pm_portal_token (token),
  INDEX idx_pm_portal_scope (project_id, kind, lease_id, contact_id, revoked_at)
);
