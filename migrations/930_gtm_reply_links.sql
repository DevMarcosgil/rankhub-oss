-- GTM D6 — the campaign↔reply link (Dec 24, 2026).
-- GTM sends are recorded in the gtm_draft_sends ledger (migration 927)
-- and delivered as CRM messages; replies land as inbound CRM messages
-- in the same conversation. Until this table nothing tied a reply back
-- to the campaign + touch that caused it, so measurement could only
-- count hand-fed replies. The reply-time matcher (src/gtm/reply-link.js)
-- stamps each attributable reply here exactly once: the UNIQUE key on
-- reply_message_id is the exactly-once mechanism (the Phase 1 claim
-- ledger pattern), and the first stamp is final — a later send never
-- rewrites which send a reply answered. Additive + idempotent.
CREATE TABLE IF NOT EXISTS gtm_reply_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  contact_id INT UNSIGNED NOT NULL,
  touch INT NOT NULL DEFAULT 1,
  sent_message_id BIGINT UNSIGNED NOT NULL,
  reply_message_id BIGINT UNSIGNED NOT NULL,
  label VARCHAR(20) NOT NULL DEFAULT 'other',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_reply_link_once (workspace_id, project_id, reply_message_id),
  KEY gtm_reply_link_campaign (workspace_id, project_id, campaign_id, touch),
  KEY gtm_reply_link_sent (sent_message_id)
) ENGINE=InnoDB;
