-- resumable
-- A directory has its own credential, lifetime and versioned set of approved listings.
CREATE TABLE IF NOT EXISTS pm_vacancy_sites (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel VARCHAR(60) NOT NULL,
  title VARCHAR(90) NOT NULL,
  intro VARCHAR(500) NOT NULL,
  include_area TINYINT NOT NULL DEFAULT 0,
  include_inquiries TINYINT NOT NULL DEFAULT 0,
  include_descriptions TINYINT NOT NULL DEFAULT 0,
  revision INT NOT NULL DEFAULT 1,
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_sealed TEXT NOT NULL,
  revoked_at DATETIME(3) NULL,
  revoked_by INT NULL,
  active_slot BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_pm_vacancy_token (token_hash),
  UNIQUE KEY uq_pm_vacancy_title (workspace_id,project_id,channel,title,active_slot)
) ENGINE=InnoDB;

-- A changed or withdrawn approval stays disabled until another explicit review.
CREATE TABLE IF NOT EXISTS pm_vacancy_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  revision INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  listing_id BIGINT NOT NULL,
  offer_hash CHAR(64) NOT NULL,
  inquiry_hash CHAR(64) NOT NULL DEFAULT '',
  disabled_at DATETIME(3) NULL,
  UNIQUE KEY uq_pm_vacancy_selection (workspace_id,project_id,site_id,revision,listing_id),
  KEY pm_vacancy_inquiry (inquiry_hash)
) ENGINE=InnoDB;

-- The first consented inquiry keeps its original public source even if a directory is renamed.
CREATE TABLE IF NOT EXISTS pm_vacancy_referrals (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  application_id BIGINT NOT NULL,
  site_id BIGINT NOT NULL,
  site_title VARCHAR(90) NOT NULL,
  revision INT NOT NULL,
  listing_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,application_id),
  KEY pm_vacancy_cards (workspace_id,project_id,site_id,application_id)
) ENGINE=InnoDB;
