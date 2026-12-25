-- resumable
-- 115_field_chat.sql — Field chat (/field/chat, 2026-10-05; spec docs/superpowers/specs/2026-10-02-jobs-camera-design.md
-- step 6 and build order 4). A user types or pastes dictated text; the model proposes ONE entry (Tally's entry kinds)
-- as a read-back card; nothing is written to a job until that user taps Confirm.
-- field_chat_messages: the conversation per user (role user|assistant), kept FIELD_CHAT_RETENTION_DAYS (default 30)
--   and purged by src/field/chat.js on every visit. proposal_id ties an assistant turn to its card. cost_usd is the
--   metered model cost of that turn (NULL for the user's own lines).
-- field_chat_proposals: one card. kind is new_job|update_job|cost|ap|invoice|payment|note|photos; input is the
--   validated store input, readback the lines the card shows; status pending|running|confirmed|canceled|failed|expired.
--   A pending card older than 24 hours can no longer be confirmed.
CREATE TABLE IF NOT EXISTS field_chat_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  role VARCHAR(10) NOT NULL,
  body TEXT NOT NULL,
  proposal_id BIGINT NULL,
  cost_usd DECIMAL(12,6) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_field_chat_messages_user (workspace_id, project_id, user_id, id),
  KEY idx_field_chat_messages_age (workspace_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS field_chat_proposals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  input JSON NOT NULL,
  readback JSON NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  result JSON NULL,
  error VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_at DATETIME(3) NULL,
  KEY idx_field_chat_proposals_user (workspace_id, project_id, user_id, status),
  KEY idx_field_chat_proposals_age (workspace_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
