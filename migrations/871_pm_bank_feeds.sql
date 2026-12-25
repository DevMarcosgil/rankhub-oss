-- resumable
-- An adapter owns its signing key. Only its Ed25519 public key is enrolled.
CREATE TABLE IF NOT EXISTS pm_bank_feeds (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  feed_id CHAR(32) NOT NULL,
  public_key VARCHAR(90) NOT NULL,
  configured_by INT NOT NULL,
  connected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY pm_feed_account (workspace_id, project_id, bank_account_id)
) ENGINE=InnoDB;

-- Identities survive key rotation, disconnection and removal of a Books import.
-- The digest is a replay check. Bank descriptions and amounts stay in Books.
CREATE TABLE IF NOT EXISTS pm_bank_feed_deliveries (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  feed_id CHAR(32) NOT NULL,
  delivery_hash CHAR(64) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  import_id BIGINT NOT NULL DEFAULT 0,
  added INT NOT NULL,
  duplicates INT NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_feed_delivery (workspace_id, project_id, bank_account_id, delivery_hash),
  INDEX pm_feed_recent (workspace_id, project_id, bank_account_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_bank_feed_items (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bank_account_id BIGINT NOT NULL,
  dedupe_key CHAR(64) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  bank_line_id BIGINT NOT NULL,
  UNIQUE KEY pm_feed_item (workspace_id, project_id, bank_account_id, dedupe_key)
) ENGINE=InnoDB;
