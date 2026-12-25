-- Quick tools lane (2026-10-01): stored drafts for the GBP Description Writer, so a plain page load shows the
-- last Run instead of paying for a new Claude call. Drafts only; nothing here is ever posted to Google.
CREATE TABLE IF NOT EXISTS quick_drafts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tool VARCHAR(48) NOT NULL,
  input JSON NULL,
  data JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_quick_drafts (project_id, tool, id)
);
