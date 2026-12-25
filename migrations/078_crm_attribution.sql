-- GHL lane batch B8 (2026-10-02): first/latest-touch attribution. A form or survey submission stores the visitor's
-- UTM source/medium/campaign and the referring host, captured by the public page. Report-time only; no tracking
-- pixel and no third-party call. MariaDB 10.11 compatible: plain ADD COLUMN, no generated columns or expression indexes.
ALTER TABLE crm_submissions ADD COLUMN utm_source VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE crm_submissions ADD COLUMN utm_medium VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE crm_submissions ADD COLUMN utm_campaign VARCHAR(150) NOT NULL DEFAULT '';
ALTER TABLE crm_submissions ADD COLUMN referrer_host VARCHAR(190) NOT NULL DEFAULT '';
CREATE INDEX idx_crm_submissions_contact ON crm_submissions (workspace_id, contact_id, id);
