-- resumable
-- Immutable scenario snapshots. Source figures never change bills or lease terms.
CREATE TABLE IF NOT EXISTS pm_forecast_cases (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  signature CHAR(64) NOT NULL,
  model_json LONGTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_forecast_case_once (workspace_id,project_id,property_id,signature)
) ENGINE=InnoDB;
-- Market observations are staff-supplied asking prices in the same city.
-- They stay separate from in-house signed lease terms and never set a rent.
CREATE TABLE IF NOT EXISTS pm_forecast_listings (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  observed_on DATE NOT NULL,
  reference VARCHAR(100) NOT NULL,
  city VARCHAR(80) NOT NULL,
  state CHAR(2) NOT NULL,
  beds TINYINT UNSIGNED NOT NULL,
  baths DECIMAL(3,1) NOT NULL,
  sqft INT NOT NULL,
  rent_cents BIGINT NOT NULL,
  term_months SMALLINT NOT NULL,
  offer_cents BIGINT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  retired_by INT NULL,
  retired_at DATETIME(3) NULL,
  slot BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY pm_forecast_listing_source (workspace_id,project_id,property_id,reference,slot)
) ENGINE=InnoDB;
-- Dated source spend for marketing analysis only. Retire an incorrect entry
-- before reusing its reference. Historical spend is retained for audit.
CREATE TABLE IF NOT EXISTS pm_forecast_spend (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  spent_on DATE NOT NULL,
  reference VARCHAR(100) NOT NULL,
  source_key VARCHAR(20) NOT NULL,
  amount_cents BIGINT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  retired_by INT NULL,
  retired_at DATETIME(3) NULL,
  slot BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY pm_forecast_spend_source (workspace_id,project_id,property_id,reference,slot),
  KEY pm_forecast_spend_period (workspace_id,project_id,property_id,spent_on)
) ENGINE=InnoDB;
