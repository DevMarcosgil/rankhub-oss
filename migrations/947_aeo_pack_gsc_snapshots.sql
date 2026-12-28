-- G-05 (Dec 27, 2026): GBP-first AEO measurement pack — stored Search Console generative-AI pulls.
-- Additive and idempotent only.
--
--   aeo_gsc_snapshots  one row per imported generative-AI pull for one project
--     (src/seo/aeo-pack.js normalizeGscImport reads the gsc-generative-ai script's output shape;
--     src/tools/aeo-pack.js stores it here). The pull itself runs under the owner's Google
--     sign-in outside RankHub (OWNER STEP); this table is the seam it lands in. AI figures are a
--     SUBSET of the overall totals — both are stored, never summed. share_* are fractions
--     (0..1) exactly as the Search Console API reports them, NULL when the overall total is 0.
CREATE TABLE IF NOT EXISTS aeo_gsc_snapshots (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_url VARCHAR(300) NOT NULL DEFAULT '',
  window_start DATE NULL,
  window_end DATE NULL,
  ai_clicks INT NOT NULL DEFAULT 0,
  ai_impressions INT NOT NULL DEFAULT 0,
  overall_clicks INT NULL,
  overall_impressions INT NULL,
  share_clicks DECIMAL(6,4) NULL,
  share_impressions DECIMAL(6,4) NULL,
  pages JSON NULL,
  baseline JSON NULL,
  imported_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_aeo_gsc_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;
