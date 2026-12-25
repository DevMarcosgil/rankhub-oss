-- resumable
-- Roofr parity lane G (2026-10-30): the public Instant Estimator flow and its owner settings, plus the measurement list and
-- preview pages. Spec: docs/re/roofr/walk-2026-10-30/HOW-IT-WORKS-instant-estimator.md and HOW-IT-WORKS-measurements-pages.md.
-- Additive and replay-safe: one ADD COLUMN per statement (the runner skips a column that already exists), CREATE TABLE IF NOT
-- EXISTS. Every default keeps an existing link behaving exactly as it did before this migration.
--
-- field_estimators (258 / 261): per-link settings of the homeowner flow. All off or empty by default.
--   range_lower_pct / range_upper_pct   widen the shown range: low × (1 − lower %) … high × (1 + upper %). 0 = as typed.
--   rounding          'exact' (whole cents, the old behaviour) or 'step' (low rounds down, high rounds up, 500-dollar steps under
--                     25,000 dollars and 1,000-dollar steps above; src/field/estimator-pages.js stepRound).
--   financing_on      1 = each card also shows an estimated monthly payment from financing_months and financing_apr_bp
--                     (annual rate in basis points, 650 = 6.50 %); financing_url is an optional "apply" link.
--   require_phone     1 = the homeowner must give a phone number (default: optional, as before).
--   sms_consent_on    1 = the contact step offers an optional "you may text me" box; the answer is kept on the submission.
--   terms_url         the owner's terms page; when set, the contact step asks for an "I agree" tick before the estimate.
--   typed_footprint   1 = a homeowner whose roof we have not measured may type the ground-floor area; the roof area is then
--                     footprint × the pitch factor of the slope they picked and the result says so. Default 0: no measure,
--                     no price (the third gate as before).
--   question_set      JSON list [{ key, required }] of the typed question catalogue (estimator-pages.js QUESTIONS) this link
--                     asks. NULL = none (the free-text `questions` column keeps working beside it).
ALTER TABLE field_estimators ADD COLUMN range_lower_pct TINYINT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN range_upper_pct TINYINT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN rounding VARCHAR(8) NOT NULL DEFAULT 'exact';
ALTER TABLE field_estimators ADD COLUMN financing_on TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN financing_months SMALLINT UNSIGNED NULL;
ALTER TABLE field_estimators ADD COLUMN financing_apr_bp INT UNSIGNED NULL;
ALTER TABLE field_estimators ADD COLUMN financing_url VARCHAR(500) NULL;
ALTER TABLE field_estimators ADD COLUMN require_phone TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN sms_consent_on TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN terms_url VARCHAR(500) NULL;
ALTER TABLE field_estimators ADD COLUMN typed_footprint TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN question_set JSON NULL;

-- The owner's own materials for the estimator (replaces the four stock roof types of field_estimator_prices once at least
-- one active row exists; the stock rows stay as the fallback). Prices are integer cents per roofing square, a low and a high
-- end per slope band (low / medium / steep) plus a flat band; a band with NULL on both ends is "not offered". NOTHING IS
-- SEEDED. story_cents_per_sq is added to both ends when the home has two or more stories (NULL = no surcharge).
CREATE TABLE IF NOT EXISTS field_estimator_materials (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  description VARCHAR(600) NOT NULL DEFAULT '',
  sort SMALLINT NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  low_low_cents BIGINT NULL,
  low_high_cents BIGINT NULL,
  medium_low_cents BIGINT NULL,
  medium_high_cents BIGINT NULL,
  steep_low_cents BIGINT NULL,
  steep_high_cents BIGINT NULL,
  flat_low_cents BIGINT NULL,
  flat_high_cents BIGINT NULL,
  story_cents_per_sq BIGINT NULL,
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimator_materials_scope (workspace_id, project_id, active, sort)
);

-- What one submission saw and chose (table from 258).
--   results          JSON list of the material cards shown (name, range in cents, monthly payment) so the results page can be
--                    shown again and the owner sees what the homeowner saw.
--   chosen_material / chosen_at   the card the homeowner pressed "Request a proposal" on.
--   roof_sqft / roof_source       the roof area the cards were priced on and where it came from: 'measure' (a final drawn
--                    measure at the address) or 'typed' (the homeowner's footprint × pitch factor).
--   sms_consent / terms_at        the optional texting consent and the time the terms box was ticked.
ALTER TABLE field_estimator_submissions ADD COLUMN results JSON NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN chosen_material VARCHAR(80) NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN chosen_at DATETIME(3) NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN roof_sqft INT UNSIGNED NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN roof_source VARCHAR(16) NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN sms_consent TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimator_submissions ADD COLUMN terms_at DATETIME(3) NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN stories VARCHAR(2) NOT NULL DEFAULT '';

-- One row per step a visitor reached on a link (opened, results, proposal, and q:<key> for each typed question answered). session_key is a random id the
-- page carries between steps; no IP, no user agent. The owner's page turns the rows into a funnel per link.
CREATE TABLE IF NOT EXISTS field_estimator_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimator_id BIGINT NOT NULL,
  step VARCHAR(24) NOT NULL,
  session_key CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimator_events (workspace_id, project_id, estimator_id, step, created_at)
);
