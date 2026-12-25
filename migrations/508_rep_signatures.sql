-- resumable
-- Roofr RX-w3-39 and RX-w3-38 (2026-11-27). Additive.
-- field_user_signatures: each user's typed signature per workspace (the text only; the script rendering is done at display and PDF time).
-- field_proposals.rep_signature_on / rep_signature_user_id: the choice made at creation. When the team setting "Company representative
-- signatures" (field_workspace_kv key proposal.rep_signatures) is on at creation, the job's sales rep login is stored here, so turning
-- the setting off later changes nothing on proposals that already exist. Proposals made before this migration read 0 / NULL.
CREATE TABLE IF NOT EXISTS field_user_signatures (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  typed_text VARCHAR(80) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
ALTER TABLE field_proposals ADD COLUMN rep_signature_on TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_proposals ADD COLUMN rep_signature_user_id INT NULL;
