-- 714 (renumbered from PR #774 591 on the Dec 9 reconciliation): Facility Maintenance Pack — page builder + multi-facility (on top of 590).
-- (a) field_facility_pages gains the page-builder columns:
--     property_id  anchors the page to a property in the EXISTING property-management build (pm_properties,
--                  migration 210) in the same workspace+project, when the facility is run inside a PM project.
--                  NULL = the page stands on the project itself (the Beattyville pilot shape: one facility per
--                  project). Name/address fall back to the property row when the page's own lines are blank.
--     org_key      groups sibling facility pages (same workspace, same org_key) for the public page's
--                  location/building switcher. '' = the workspace's default group.
--     display_name / address_line / contact_line: the header lines the page shows; blank = fall back
--                  (property name/address, then project name).
--     settings     JSON per-page OVERRIDES for the public page (theme colors, layout preset, tab toggles,
--                  bid visibility, header/logo image storage keys). Resolution order, in code
--                  (src/field/facility-settings.js): built-in DEFAULT theme <- org defaults <- page overrides.
-- (b) field_facility_org_settings: the organization-level defaults (one row per workspace + org_key) that
--     per-building pages override. Same settings JSON shape.
-- (c) Beattyville seed: the pilot facility page row for production project 21, configured with the default
--     theme, DISABLED (enabled = 0) and keyless — an admin sets the two keys and enables it from
--     Field > Facility. The INSERT ... SELECT is a no-op wherever project 21 is not the Beattyville project
--     (test databases, other installs), and NOT EXISTS makes replay a no-op.
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS property_id BIGINT NULL;
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS org_key VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS display_name VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS address_line VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS contact_line VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE field_facility_pages ADD COLUMN IF NOT EXISTS settings JSON NULL;
CREATE TABLE IF NOT EXISTS field_facility_org_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  org_key VARCHAR(60) NOT NULL DEFAULT '',
  settings JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_facility_org (workspace_id, org_key)
) ENGINE=InnoDB;
INSERT INTO field_facility_pages (workspace_id, project_id, slug, elder_key_hash, volunteer_key_hash, enabled, org_key, display_name, address_line, settings)
SELECT p.workspace_id, p.id, 'beattyville', '', '', 0, 'beattyville', 'Sample Community Facility', '100 Facility Way, Sampletown, KY 40001',
  '{"theme":{"primary":"#4a6da7","accent":"#2f6db3","background":"#ffffff"},"layout":"mobile-stack","tabs":{"open":true,"current":true,"history":true,"inventory":true},"show_bid":true,"header_image_key":"","header_image_mime":"","logo_key":"","logo_mime":""}'
FROM projects p
WHERE p.id = 21
  AND NOT EXISTS (SELECT 1 FROM field_facility_pages f WHERE f.workspace_id = p.workspace_id AND f.project_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM field_facility_pages f2 WHERE f2.slug = 'beattyville');
