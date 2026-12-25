-- GTM Phase 3 completion (Dec 24, 2026): the draft-send claim ledger.
-- The activation drafter queues outreach drafts as Tier-2 approvals
-- (payload kind 'outreach-draft'); executing one materializes the
-- approved draft as a real CRM message and attaches it to the Tier-3
-- batch send approval for its campaign+touch. This table is the
-- exactly-once record of that materialization — the Phase 1 claim
-- ledger pattern (gtm_enrich_claims) applied to draft sends: the
-- approval's entity_ref is unique per workspace+project, so executing
-- the same approval twice, or approving a drafter re-run's fresh
-- approval for the same draft, reuses the one message and the one
-- batch entry instead of duplicating either. Additive + idempotent.
CREATE TABLE IF NOT EXISTS gtm_draft_sends (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  entity_ref VARCHAR(120) NOT NULL,
  approval_id INT UNSIGNED NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  contact_id INT UNSIGNED NOT NULL,
  touch INT NOT NULL DEFAULT 1,
  channel VARCHAR(20) NOT NULL DEFAULT 'email',
  message_id BIGINT UNSIGNED NULL,
  batch_approval_id INT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_draft_send_once (workspace_id, project_id, entity_ref),
  KEY gtm_draft_send_batch (workspace_id, project_id, campaign_id, touch),
  KEY gtm_draft_send_message (message_id)
) ENGINE=InnoDB;
