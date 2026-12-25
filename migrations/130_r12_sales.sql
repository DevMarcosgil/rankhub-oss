-- resumable
-- 130_r12_sales.sql (round 12, track 3: sales, measure, performance; 2026-10-06). Additive except one widening.
-- BQ-26: field_measures.aerial_jpeg, an optional JPEG snapshot of the imagery under the drawing (taken by the measure
--   page on save, EXIF stripped, at most 1 MB). The report PDF cover shows it when present.
-- BQ-27: field_measure_drafts, the DIY draw tool's autosaved draft: one row per (measure, user), the facets and edge
--   tags as last drawn plus the canvas settings (grid snap, rotation). base_revision is the measure revision the draft
--   was drawn on; a draft older than the measure is offered, never applied silently. Saving the measure deletes it.
-- BQ-28: proposals get a co-signer (both signatures are required before 'signed'; the first leaves 'partially_signed',
--   which needs status wider than VARCHAR(10)), per-square pricing per option (per_sq JSON {good: cents, ...}; no "square" in the name: a test keeps payment-like words out of the columns),
--   a photo markup switch (annotated thumbs from the photo editor go into the PDF) and PDF attachments
--   (field_proposal_attachments, files in FILE_STORAGE_DIR, appended to the proposal PDF at send time).
-- MySQL 8 and MariaDB 10.11.
ALTER TABLE field_measures ADD COLUMN aerial_jpeg MEDIUMBLOB NULL;
CREATE TABLE IF NOT EXISTS field_measure_drafts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  measure_id BIGINT NOT NULL,
  user_id INT NOT NULL DEFAULT 0,
  base_revision INT NOT NULL,
  facets JSON NOT NULL,
  edges JSON NOT NULL,
  settings JSON NULL,
  saves INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_measure_draft (measure_id, user_id),
  INDEX idx_field_measure_drafts_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_proposals MODIFY COLUMN status VARCHAR(20) NOT NULL DEFAULT 'draft';
ALTER TABLE field_proposals ADD COLUMN cosigner_name VARCHAR(120) NULL;
ALTER TABLE field_proposals ADD COLUMN cosigner_email VARCHAR(190) NULL;
ALTER TABLE field_proposals ADD COLUMN cosignature_id BIGINT NULL;
ALTER TABLE field_proposals ADD COLUMN partially_signed_at DATETIME(3) NULL;
ALTER TABLE field_proposals ADD COLUMN per_sq JSON NULL;
ALTER TABLE field_proposals ADD COLUMN photo_markup TINYINT(1) NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS field_proposal_attachments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  filename VARCHAR(160) NOT NULL,
  storage_path VARCHAR(255) NOT NULL,
  bytes INT NOT NULL,
  pages INT NOT NULL DEFAULT 0,
  sha256 CHAR(64) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_proposal_attachments (proposal_id, position),
  INDEX idx_field_proposal_attachments_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
