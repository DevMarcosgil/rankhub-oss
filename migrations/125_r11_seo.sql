-- resumable
-- 125_r11_seo.sql (r11 Track E, BQ-35 / BQ-09, 2026-10-05). The Site Audit crawler keeps the anchor text of each link it
-- records, so the audit can show internal links per page, an anchor-text table and internal-link opportunities.
-- NULL for links crawled before this migration (the next crawl fills it). Works on MySQL 8 and MariaDB 10.11; a re-run
-- after a partial apply stops at ER_DUP_FIELDNAME, which the runner treats as already applied.
ALTER TABLE crawl_links ADD COLUMN anchor VARCHAR(255) NULL;
