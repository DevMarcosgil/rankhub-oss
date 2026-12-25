-- Study-First Website Builder stage (STUDY_FIRST, Dec 23, 2026).
-- Migration 919: next free number on main as of Dec 23, 2026
-- (918_founding_presale_events is the tip). Additive + idempotent, repo rule 11.
--
-- wb_study_corpora  one row per (workspace, category): the reference corpus
--                   a category's pages are designed against, plus the pattern
--                   brief distilled from it.
--                     workspace_id = 0  the system seed (the Dec 23, 2026
--                       trial corpus: 38 roofing homepages) — visible to every
--                       workspace as the fallback until the workspace stores
--                       its own row (re-study or brief edit, copy-on-write).
--                     corpus      JSON array of normalized per-site records
--                       (pattern signals only — no page text, no screenshots).
--                     brief_md    the pattern brief as markdown: stored,
--                       editable per workspace, fed into page generation as
--                       the design brief.
--                     brief_json  the same brief structured: measured
--                       counts, CTA ranking, canonical section order, rules.
--                     cost_usd    what the last (re)study cost, measured in
--                       Firecrawl scrapes x the per-scrape rate.
--                   Written ONLY while STUDY_FIRST=1 (and WEBSITE_BUILDER=1);
--                   with the flag off nothing reads or writes this table and
--                   the Website Builder behaves exactly as WB-2.
CREATE TABLE IF NOT EXISTS wb_study_corpora (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT NOT NULL DEFAULT 0,
  category VARCHAR(80) NOT NULL,
  label VARCHAR(160) NOT NULL DEFAULT '',
  source VARCHAR(20) NOT NULL DEFAULT 'seed',
  site_count INT NOT NULL DEFAULT 0,
  corpus JSON NULL,
  brief_md MEDIUMTEXT NULL,
  brief_json JSON NULL,
  cost_usd DECIMAL(10,4) NOT NULL DEFAULT 0,
  created_by BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_wb_study_ws_cat (workspace_id, category),
  KEY idx_wb_study_cat (category)
) ENGINE=InnoDB;
