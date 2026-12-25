-- 248_realty_offers_tours.sql (Realty lane, 2026-10-17): buyer offer comparison with an estimated seller net sheet, and the
-- multi-stop buyer tour with an optional no-login share link. Parity rows: parity-command (Offers and offer comparisons),
-- parity-realty-field-roles 1.13 / 2.13 (offer comparison) and 2.5 (buyer tour sheet). Nothing here sends anything.
-- resumable
-- Money is integer cents (BIGINT); percentages are basis points (600 = 6.00%). A NULL deduction on the net sheet means
-- "not entered": the page shows it as not entered and labels the net an estimate that leaves it out. No rate has a default
-- here. rf_offers.status                received | countered | accepted | rejected | withdrawn
-- rf_offers.financing                   cash | conventional | fha | va | usda | other
-- rf_offer_sheets.transfer_tax_mode     none (not entered) | krs_142_050 (50 cents per 500 dollars or fraction, on the grantor)
--                                       | rate (transfer_tax_bps typed by the agent)
-- rf_offers.opportunity_id              the CRM deal this offer belongs to (crm_opportunities.property_id link, migration 240); 0 = none
-- rf_tours.start_time                   HH:MM on a 24-hour clock, the wall clock where the tour happens (no time zone is stored)
-- rf_tour_stops.drive_minutes           minutes driving TO this stop from the one before (from the start point for stop 1), typed by hand
-- rf_tour_stops.showing_id              an rf_showings row booked for this stop (migration 222); 0 = none
-- rf_tour_links.token_hash              sha256 hex of the 32-hex link token; the token itself is never stored
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS rf_offers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  opportunity_id BIGINT NOT NULL DEFAULT 0,
  buyer_name VARCHAR(120) NOT NULL DEFAULT '',
  agent_name VARCHAR(120) NOT NULL DEFAULT '',
  price_cents BIGINT NOT NULL DEFAULT 0,
  earnest_cents BIGINT NOT NULL DEFAULT 0,
  financing VARCHAR(12) NOT NULL DEFAULT 'conventional',
  down_payment_cents BIGINT NOT NULL DEFAULT 0,
  concessions_cents BIGINT NOT NULL DEFAULT 0,
  warranty_cents BIGINT NOT NULL DEFAULT 0,
  appraisal_gap_cents BIGINT NOT NULL DEFAULT 0,
  inspection_days INT NULL,
  closing_on DATE NULL,
  possession VARCHAR(160) NOT NULL DEFAULT '',
  contingencies TEXT NOT NULL,
  notes TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'received',
  decided_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  revision INT NOT NULL DEFAULT 1,
  INDEX idx_rf_offers_property (project_id, property_id, archived_at, id)
);
CREATE TABLE IF NOT EXISTS rf_offer_sheets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  commission_bps INT NULL,
  closing_costs_cents BIGINT NULL,
  payoff_cents BIGINT NULL,
  other_cents BIGINT NULL,
  other_label VARCHAR(80) NOT NULL DEFAULT '',
  transfer_tax_mode VARCHAR(12) NOT NULL DEFAULT 'none',
  transfer_tax_bps INT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_rf_offer_sheet (project_id, property_id)
);
CREATE TABLE IF NOT EXISTS rf_tours (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  tour_on DATE NOT NULL,
  start_time CHAR(5) NOT NULL,
  agent_name VARCHAR(120) NOT NULL DEFAULT '',
  notes TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'planned',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  revision INT NOT NULL DEFAULT 1,
  INDEX idx_rf_tours_scope (project_id, tour_on, id),
  INDEX idx_rf_tours_contact (project_id, contact_id, tour_on)
);
CREATE TABLE IF NOT EXISTS rf_tour_stops (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tour_id BIGINT NOT NULL,
  position INT NOT NULL,
  property_id BIGINT NOT NULL DEFAULT 0,
  address VARCHAR(255) NOT NULL DEFAULT '',
  showing_minutes INT NOT NULL DEFAULT 30,
  drive_minutes INT NOT NULL DEFAULT 0,
  note VARCHAR(300) NOT NULL DEFAULT '',
  showing_id BIGINT NOT NULL DEFAULT 0,
  INDEX idx_rf_tour_stops (project_id, tour_id, position)
);
CREATE TABLE IF NOT EXISTS rf_tour_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tour_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME(3) NULL,
  UNIQUE KEY uq_rf_tour_link_hash (token_hash),
  INDEX idx_rf_tour_links (project_id, tour_id, revoked_at)
);
