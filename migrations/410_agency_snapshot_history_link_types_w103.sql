-- resumable
-- GHL parity W10.3 (snapshot version history D-A6-054, share link types GHL-803). Additive only.
--   agency_snapshot_versions   one row per version of an agency snapshot: the counts, the item keys of that version (JSON, names
--                              and a short hash per item, never item content) and who saved it. Written only with
--                              CRM_AGENCY_SNAPSHOT_HISTORY=1; a snapshot saved before the flag has no rows for its earlier versions.
--   agency_snapshot_links      audience: anyone (the link as it always was), email (only the signed-in address whose hash is
--                              audience_hash may load it), agency (only into the agency's own workspace), sub_account (only into a
--                              sub-account of the agency). audience_hash is the SHA-256 of the lower-cased address, never the address.
CREATE TABLE IF NOT EXISTS agency_snapshot_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  snapshot_id BIGINT NOT NULL,
  version INT NOT NULL,
  counts TEXT NULL,
  items MEDIUMTEXT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_snapshot_versions (snapshot_id, version),
  INDEX idx_snapshot_versions_ws (workspace_id, snapshot_id)
);
ALTER TABLE agency_snapshot_links ADD COLUMN audience VARCHAR(12) NOT NULL DEFAULT 'anyone';
ALTER TABLE agency_snapshot_links ADD COLUMN audience_hash CHAR(64) NULL;
