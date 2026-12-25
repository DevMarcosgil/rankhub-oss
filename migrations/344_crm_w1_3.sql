-- resumable
-- GoHighLevel parity W1.3 (companies, forecast, pipeline admin, deal files and contacts). Additive and replay-safe: no existing row is rewritten.
--   crm_companies.owner_id        the team member who owns a company (NULL = nobody), filterable on the list
--   crm_company_tags              tags on a company (up to 20 per company)
--   crm_company_lists             saved company views: filters, sort, columns and a share level (private | view | edit)
--   crm_pipelines.share_mode      who may use the pipeline: all | selected | exclude (an owner or admin always has full access)
--   crm_pipelines.default_level   the level people not named in crm_pipeline_access get in mode all / exclude: view | edit | none
--   crm_pipelines.sort_order      the order pipelines are listed in (0 = by id, as before)
--   crm_pipelines.stage_display   how stage colors show: dot | tint | none
--   crm_pipelines.dashboard_visible  whether the pipeline appears in the dashboard pipeline picker
--   crm_pipeline_access           a named person's level on one pipeline: view | edit | none
--   crm_stages.color              #rrggbb, NULL = no color
--   crm_stages.win_probability    percent 0-100 for the weighted forecast, NULL = not set
--   crm_opportunities.probability a deal's own percent that overrides its stage (NULL = use the stage)
--   crm_opportunities.close_pushes how many times the expected close date was moved later (forecast risk)
--   crm_opportunity_contacts      extra contacts on one deal (the first contact stays crm_opportunities.contact_id)
--   crm_opportunity_files         files attached to a deal (bytes live in FILE_STORAGE_DIR, see src/field/files.js)
ALTER TABLE crm_companies ADD COLUMN owner_id INT NULL;
ALTER TABLE crm_companies ADD INDEX idx_crm_companies_owner (workspace_id, project_id, owner_id);

CREATE TABLE IF NOT EXISTS crm_company_tags (
  company_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tag VARCHAR(50) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (company_id, tag),
  INDEX idx_crm_company_tags (workspace_id, project_id, tag)
);

CREATE TABLE IF NOT EXISTS crm_company_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  filters JSON NOT NULL,
  sort_key VARCHAR(20) NOT NULL DEFAULT 'name',
  sort_dir VARCHAR(4) NOT NULL DEFAULT 'asc',
  columns JSON NULL,
  share VARCHAR(8) NOT NULL DEFAULT 'private',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_company_lists (workspace_id, project_id, id)
);

ALTER TABLE crm_pipelines ADD COLUMN share_mode VARCHAR(10) NOT NULL DEFAULT 'all';
ALTER TABLE crm_pipelines ADD COLUMN default_level VARCHAR(5) NOT NULL DEFAULT 'view';
ALTER TABLE crm_pipelines ADD COLUMN sort_order INT NOT NULL DEFAULT 0;
ALTER TABLE crm_pipelines ADD COLUMN stage_display VARCHAR(5) NOT NULL DEFAULT 'dot';
ALTER TABLE crm_pipelines ADD COLUMN dashboard_visible TINYINT(1) NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS crm_pipeline_access (
  pipeline_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  level VARCHAR(5) NOT NULL,
  PRIMARY KEY (pipeline_id, user_id),
  INDEX idx_crm_pipeline_access (workspace_id, project_id, user_id)
);

ALTER TABLE crm_stages ADD COLUMN color VARCHAR(7) NULL;
ALTER TABLE crm_stages ADD COLUMN win_probability TINYINT UNSIGNED NULL;
ALTER TABLE crm_opportunities ADD COLUMN probability TINYINT UNSIGNED NULL;
ALTER TABLE crm_opportunities ADD COLUMN close_pushes SMALLINT UNSIGNED NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS crm_opportunity_contacts (
  opportunity_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  role VARCHAR(40) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (opportunity_id, contact_id),
  INDEX idx_crm_opportunity_contacts (workspace_id, project_id, contact_id)
);

CREATE TABLE IF NOT EXISTS crm_opportunity_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  opportunity_id BIGINT NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes INT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(160) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_opportunity_files (workspace_id, project_id, opportunity_id, id)
);
