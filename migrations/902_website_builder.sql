-- Website Builder WB-2 (2026-12-19, flag WEBSITE_BUILDER, default off):
-- Sites — template catalog, sites, pages mirror, assets, leads and the
-- wb_site_versions snapshot log that powers the Agentic Editor's
-- Undo/Redo/History/Restore (spec §3.2/§3.3, amended Dec 19 07:29 ET).
-- Number 902 (renumbered at merge, Dec 20, 2026): built as 895 on Dec 19
-- when 894 was highest, but by merge time main had settled 895=pm_facility_links,
-- 896=harness_routines_inbox, 897=harness_takeover, 898=platform_admin,
-- 899=paid_signup, 900=onboarding_wizard_events, 901=rsi_seo_aeo_experiments;
-- 902 is next free on main e571af39fe (production bfbbc43, migrations 602).
CREATE TABLE IF NOT EXISTS wb_site_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(80) NOT NULL,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(60) NOT NULL,
  description VARCHAR(300) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wb_site_template_slug (slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wb_sites (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  template_slug VARCHAR(80) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  head_seq INT NOT NULL DEFAULT 1,
  live_seq INT NULL,
  created_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wb_site_scope_slug (workspace_id, project_id, slug),
  INDEX idx_wb_sites_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wb_site_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  site_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  seq INT NOT NULL,
  summary VARCHAR(300) NOT NULL,
  actor VARCHAR(20) NOT NULL DEFAULT 'user',
  kind VARCHAR(20) NOT NULL DEFAULT 'edit',
  checkpoint_name VARCHAR(120) NULL,
  snapshot JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wb_site_version_seq (site_id, seq),
  INDEX idx_wb_site_versions_scope (workspace_id, project_id, site_id, seq)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wb_site_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  site_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  slug VARCHAR(120) NOT NULL,
  title VARCHAR(200) NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wb_site_page (site_id, slug),
  INDEX idx_wb_site_pages_scope (workspace_id, project_id, site_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wb_site_assets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  kind VARCHAR(40) NOT NULL DEFAULT 'image',
  url VARCHAR(1000) NOT NULL,
  label VARCHAR(200) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_wb_site_assets_scope (workspace_id, project_id, site_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wb_site_leads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  name VARCHAR(160) NULL,
  phone VARCHAR(60) NULL,
  email VARCHAR(200) NULL,
  message TEXT NULL,
  job_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_wb_site_leads_scope (workspace_id, project_id, site_id)
) ENGINE=InnoDB;

INSERT IGNORE INTO wb_site_templates (slug, name, category, description) VALUES
  ('summit-lead', 'Summit Lead', 'Landing Page', 'Dark premium landing page, phone-first, estimate form above the fold. Built for roofing and contractor lead generation.'),
  ('trade-pro', 'Trade Pro', 'Business', 'Full service-company site: hero, services, work gallery, reviews, service stats and contact. The flagship for trades.'),
  ('clean-local', 'Clean Local', 'Business', 'Light, fast, minimal local-service site in the Astra style. Any local service: plumbing, HVAC, cleaning, tree work.'),
  ('one-page-link', 'One-Page Link', 'One-Page', 'Link-in-bio / digital business card with booking CTA and reviews. The fastest publish in the catalog.');
