-- resumable
-- Roofr re-audit 2026-10-30, lane H (proposal lists, builder sections, templates, change-order list). Additive only: one ADD COLUMN
-- per statement (the runner skips a column that already exists), so a replay after a crash is safe. MySQL 8 and MariaDB 10.11.
--   field_proposals.outcome / outcome_at / outcome_by / outcome_note   won or lost marked by hand, independent of the signature.
--   field_proposals.copied_from      the proposal this one was copied from.
--   field_proposals.cover_layout / cover_title   cover style (classic, minimal, photo_top) and the title printed on it.
--   field_proposals.sections         JSON ordered list of sections (id, type, name, visible, content). NULL = the default list.
--   field_templates.cover_layout / cover_title / sections   the same three, copied onto every proposal made from the template.
--   field_proposal_events            what was done by hand to a proposal: won, lost, reopened, copied, snapshot.
--   field_proposal_versions          PDF snapshots of a proposal, numbered per proposal.
ALTER TABLE field_proposals ADD COLUMN outcome VARCHAR(8) NULL;
ALTER TABLE field_proposals ADD COLUMN outcome_at DATETIME(3) NULL;
ALTER TABLE field_proposals ADD COLUMN outcome_by INT NULL;
ALTER TABLE field_proposals ADD COLUMN outcome_note VARCHAR(255) NULL;
ALTER TABLE field_proposals ADD COLUMN copied_from BIGINT NULL;
ALTER TABLE field_proposals ADD COLUMN cover_layout VARCHAR(16) NULL;
ALTER TABLE field_proposals ADD COLUMN cover_title VARCHAR(160) NULL;
ALTER TABLE field_proposals ADD COLUMN sections JSON NULL;
ALTER TABLE field_templates ADD COLUMN cover_layout VARCHAR(16) NULL;
ALTER TABLE field_templates ADD COLUMN cover_title VARCHAR(160) NULL;
ALTER TABLE field_templates ADD COLUMN sections JSON NULL;
CREATE TABLE IF NOT EXISTS field_proposal_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_proposal_events (workspace_id, project_id, proposal_id, id)
);
CREATE TABLE IF NOT EXISTS field_proposal_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  version_no INT NOT NULL,
  pdf_path VARCHAR(255) NOT NULL,
  pdf_sha256 CHAR(64) NOT NULL,
  bytes INT NOT NULL DEFAULT 0,
  note VARCHAR(120) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_proposal_versions (proposal_id, version_no),
  INDEX idx_field_proposal_versions (workspace_id, project_id, proposal_id)
);
