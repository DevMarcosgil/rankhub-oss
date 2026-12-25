-- resumable
-- Custom domains, countdown timers and QR extras for native sites (lane 11).
--   site_domains       a domain the owner points at RankHub. Ownership is proved by a TXT record at _rankhub.<domain>
--                      holding verify_token; nothing is served for a domain until that record is seen. ssl_status is set
--                      from a real TLS check (src/sites/domains.js), never assumed.
--   site_timers        fixed (one deadline), recurring (next weekly slot), evergreen (N minutes after a visitor's first view)
--   site_timer_starts  when an evergreen timer started for one visitor or contact key (hashed, never the raw value)
--   crm_qr_codes       kind=url is the old behaviour; kind=vcard carries a contact card in payload
CREATE TABLE IF NOT EXISTS site_domains (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NULL,
  domain VARCHAR(190) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'root',
  source VARCHAR(10) NOT NULL DEFAULT 'connected',
  verify_token CHAR(32) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  ssl_status VARCHAR(12) NOT NULL DEFAULT 'pending',
  last_check_at DATETIME(3) NULL,
  last_check_detail VARCHAR(300) NOT NULL DEFAULT '',
  verified_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_domain (domain),
  KEY ix_site_domain_scope (workspace_id, project_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_timers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'fixed',
  config TEXT NOT NULL,
  expiry_redirect VARCHAR(500) NOT NULL DEFAULT '',
  token CHAR(32) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  UNIQUE KEY uq_site_timer_token (token),
  KEY ix_site_timer_scope (workspace_id, project_id, archived_at)
);

CREATE TABLE IF NOT EXISTS site_timer_starts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  timer_id BIGINT NOT NULL,
  who_hash CHAR(32) NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_timer_who (timer_id, who_hash),
  KEY ix_site_timer_start_scope (workspace_id, project_id)
);

ALTER TABLE crm_qr_codes ADD COLUMN kind VARCHAR(8) NOT NULL DEFAULT 'url';
ALTER TABLE crm_qr_codes ADD COLUMN payload TEXT NULL;
