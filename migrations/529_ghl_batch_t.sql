-- 529 (GHL parity Wave 3, Batch T — W9.3 phone/ads + W9.4 ads, 2026-11-30): the storage the Batch T rows need.
-- Everything additive + idempotent; no existing column is changed and no row is rewritten. Every new feature reads
-- these only behind its own default-off CRM_* flag, so applying this migration alone changes no behaviour.
--   ad_campaign_templates   GHL-327: a named campaign spec an owner saved to start new drafts from (spec only,
--                           never external ids).
--   ad_audiences            D-A5-033: customer-list audiences hashed from a CRM smart list, and lookalikes of one;
--                           the hashed member rows themselves are never stored, only counts and the source.
--   ad_lead_form_maps       D-A5-050: per lead-form mapping of Meta question keys to CRM custom field keys.
--   ad_lead_log             D-A5-050: one row per lead that arrived (imported or skipped, with the reason).
--   ad_preview_links        D-A5-043: revocable share links for a local ad preview (only the token hash is stored).
--   ad_pixels               D-A5-048: a Meta pixel recorded from the Ad Manager (external id only when Meta made
--                           one); D-A5-112 reads the project pixel from here for published pages.
--   crm_a2p_brand_profiles  GHL-761: the A2P brand registration profile (the business facts The Campaign Registry
--                           asks for) with a readiness check; the tax id is sealed, only its last two are shown.
--   crm_phone_addresses     GHL-775: verified address records used by regulatory bundles.
--   crm_phone_bundles       GHL-775: regulatory bundle records (country, end-user type, status, provider SID).

CREATE TABLE IF NOT EXISTS ad_campaign_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  platform VARCHAR(10) NOT NULL DEFAULT 'meta',
  spec MEDIUMTEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_tpl_name (workspace_id, project_id, name),
  KEY idx_ad_tpl_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS ad_audiences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(20) NOT NULL DEFAULT 'smart_list',
  source_ref VARCHAR(200) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  external_id VARCHAR(120) NULL,
  contact_count INT NOT NULL DEFAULT 0,
  matched_count INT NOT NULL DEFAULT 0,
  note VARCHAR(300) NOT NULL DEFAULT '',
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_aud_name (workspace_id, project_id, name),
  KEY idx_ad_aud_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS ad_lead_form_maps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  form_id VARCHAR(120) NOT NULL,
  page_id VARCHAR(120) NOT NULL DEFAULT '',
  mapping TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_leadmap_form (workspace_id, project_id, form_id),
  KEY idx_ad_leadmap_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS ad_lead_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  lead_id VARCHAR(120) NOT NULL,
  form_id VARCHAR(120) NOT NULL DEFAULT '',
  contact_id BIGINT UNSIGNED NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'imported',
  reason VARCHAR(300) NOT NULL DEFAULT '',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_leadlog_lead (workspace_id, project_id, lead_id),
  KEY idx_ad_leadlog_project (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS ad_preview_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  campaign_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at TIMESTAMP(3) NULL,
  revoked_at TIMESTAMP(3) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_preview_token (token_hash),
  KEY idx_ad_preview_campaign (workspace_id, project_id, campaign_id)
);

CREATE TABLE IF NOT EXISTS ad_pixels (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  pixel_id VARCHAR(40) NOT NULL DEFAULT '',
  external_id VARCHAR(120) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'local',
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ad_pixel_project (workspace_id, project_id, pixel_id),
  KEY idx_ad_pixel_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_a2p_brand_profiles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  legal_name VARCHAR(200) NOT NULL DEFAULT '',
  entity_type VARCHAR(40) NOT NULL DEFAULT '',
  vertical VARCHAR(60) NOT NULL DEFAULT '',
  website VARCHAR(300) NOT NULL DEFAULT '',
  street VARCHAR(200) NOT NULL DEFAULT '',
  city VARCHAR(120) NOT NULL DEFAULT '',
  region VARCHAR(120) NOT NULL DEFAULT '',
  postal VARCHAR(20) NOT NULL DEFAULT '',
  country VARCHAR(2) NOT NULL DEFAULT 'US',
  contact_name VARCHAR(120) NOT NULL DEFAULT '',
  contact_email VARCHAR(200) NOT NULL DEFAULT '',
  contact_phone VARCHAR(40) NOT NULL DEFAULT '',
  tax_id_sealed TEXT NULL,
  tax_id_last2 VARCHAR(2) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  updated_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_a2p_brand_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_phone_addresses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  street VARCHAR(200) NOT NULL DEFAULT '',
  city VARCHAR(120) NOT NULL DEFAULT '',
  region VARCHAR(120) NOT NULL DEFAULT '',
  postal VARCHAR(20) NOT NULL DEFAULT '',
  country VARCHAR(2) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  provider_sid VARCHAR(64) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_phone_addr_name (workspace_id, project_id, name),
  KEY idx_phone_addr_project (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_phone_bundles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  country VARCHAR(2) NOT NULL DEFAULT '',
  end_user_type VARCHAR(20) NOT NULL DEFAULT 'business',
  address_id BIGINT UNSIGNED NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  provider_sid VARCHAR(64) NULL,
  requirements_note VARCHAR(500) NOT NULL DEFAULT '',
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_phone_bundle_name (workspace_id, project_id, name),
  KEY idx_phone_bundle_project (workspace_id, project_id)
);
