-- resumable
-- Share one estimate with another company in RankHub (CE-41).
-- access is read or revise. show_totals defaults off so the other company does not see totals.
-- The other company is another workspace and project the person already belongs to.
-- No prices are stored on the grant.
CREATE TABLE IF NOT EXISTS field_estimate_shares (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  grantee_workspace_id INT NOT NULL,
  grantee_project_id INT NOT NULL,
  access VARCHAR(12) NOT NULL,
  show_totals TINYINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimate_share (estimate_id, grantee_workspace_id, grantee_project_id),
  INDEX idx_field_estimate_shares_grantee (grantee_workspace_id, grantee_project_id, estimate_id)
);
