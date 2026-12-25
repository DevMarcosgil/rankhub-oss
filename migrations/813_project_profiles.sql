-- resumable
-- Public business profile pages (/pros/<domain>/, src/profiles.js + src/routes/pros-public.js): the free
-- in-house replacement for paid vendor profiles (Contractor ToolStack's $149/mo Verified Vendor Profile was
-- rejected by the owner on 2026-12-15 — "I don't want to pay for something you can code"). One row per
-- project: the owner-edited public facts (tagline, description, services, service area, phone) plus the
-- public on/off switch. public_enabled defaults to 0 — a profile 404s until the owner turns it on.
-- Additive only; the P28 (AI My Pros) seed lives in scripts/seed-pros-profile-aimypros.mjs, not here.
CREATE TABLE IF NOT EXISTS project_profiles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tagline VARCHAR(191) NOT NULL DEFAULT '',
  description TEXT NULL,
  services JSON NULL,
  service_area VARCHAR(191) NOT NULL DEFAULT '',
  phone VARCHAR(32) NOT NULL DEFAULT '',
  public_enabled TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_project_profiles_project (project_id),
  INDEX idx_project_profiles_scope (workspace_id, project_id)
) ENGINE=InnoDB;
