-- KW Wave 3 F9 (Dec 24, 2026): direct mail as a campaign channel.
-- crm_campaigns already carries a channel column; channel='mail' needs no
-- schema change there. What is new is the per-piece record: one row per
-- frozen-audience contact, queued -> exported (the print-ready pack) ->
-- mailed (marked by hand; no external mail API in v1). cost_cents is the
-- per-piece print+postage cost in integer cents when known. Additive +
-- idempotent.
CREATE TABLE IF NOT EXISTS crm_mail_pieces (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'queued',
  cost_cents INT NULL,
  exported_at DATETIME(3) NULL,
  mailed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_mail_piece (campaign_id, contact_id),
  INDEX idx_crm_mail_pieces (workspace_id, project_id, campaign_id, status)
) ENGINE=InnoDB;
