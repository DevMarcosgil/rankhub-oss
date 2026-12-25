-- Migration 891: W7 Stage 3 — Agent Market (flag AGENT_MARKET, src/agents/market.js). Additive only.
-- Migration number: 891. Basis (repo rule 11, stated at build time, Dec 18 2026):
-- the base branch (claude/w7-company-templates-2026-12-18, Stage 2) tops the
-- ledger at 890 (va_company_templates) and its docs/MAP.md states "Next free
-- migration number: 891". 891 is that next free number on this lane's base.
-- A market listing is a Stage 2 template document (an agent package's closure
-- or a whole company template) offered for sale by one workspace. The payload
-- is the same structure-only document Stage 2 defines: it must pass the
-- secret/record scanner in src/agents/templates.js before it is stored, again
-- before a curator approves it, and again before a purchase installs it —
-- scan-before-install is non-negotiable (the ClawHavoc precedent, Feb 2026:
-- an open registry that skipped pre-publication scanning shipped malware).
-- Listings are curated: draft -> pending (seller submits) -> live (platform
-- curator only) / rejected; a seller can retire. Browse reads are meta only —
-- the payload is never served to a non-buyer; it crosses workspaces only
-- inside a recorded purchase, into the buyer's workspace, through the Stage 2
-- install path.
-- Terms (Marcos, Dec 16 2026): sellers set their own one-time price in integer
-- cents (free allowed); the platform take is 5%, recorded on every sale as
-- gross / platform_fee / seller_net. There is no platform Stripe Connect in
-- the codebase and the platform Stripe module is subscription checkout for
-- RankHub plans only, so a paid sale is recorded with
-- payment_status='pending_collection' — the ledger and the install are real,
-- money movement is NOT wired by this migration or its module.
-- Ship dark: nothing reads or writes these tables while AGENT_MARKET is off.
-- MariaDB contract per migration 725: bare ENGINE=InnoDB, no CHARSET/COLLATE,
-- workspace_id INT NOT NULL, BIGINT satellite keys, INT user keys.
CREATE TABLE IF NOT EXISTS va_market_listings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  seller_workspace_id INT NOT NULL,
  seller_user_id INT NULL,
  slug VARCHAR(140) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'template',
  title VARCHAR(180) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  price_cents INT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  payload_json LONGTEXT NOT NULL,
  checksum_sha256 CHAR(64) NOT NULL,
  scan_json TEXT NULL,
  reject_reason VARCHAR(500) NULL,
  live_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vml_seller_slug (seller_workspace_id, slug),
  KEY idx_vml_seller (seller_workspace_id),
  KEY idx_vml_status (status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_market_sales (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  listing_id BIGINT NOT NULL,
  seller_workspace_id INT NOT NULL,
  buyer_workspace_id INT NOT NULL,
  buyer_user_id INT NULL,
  buyer_project_id INT NOT NULL,
  gross_cents INT NOT NULL DEFAULT 0,
  platform_fee_cents INT NOT NULL DEFAULT 0,
  seller_net_cents INT NOT NULL DEFAULT 0,
  payment_status VARCHAR(24) NOT NULL DEFAULT 'pending_collection',
  install_report_json TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vms_listing_buyer_project (listing_id, buyer_workspace_id, buyer_project_id),
  KEY idx_vms_seller (seller_workspace_id),
  KEY idx_vms_buyer (buyer_workspace_id)
) ENGINE=InnoDB;
