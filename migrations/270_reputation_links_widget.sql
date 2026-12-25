-- resumable
-- GHL parity lane 5 (2026-10-19), Reputation: several review links with request balancing, widget layout and filters,
-- and the rating that counts as negative. Additive; one ADD COLUMN per statement so a replay is safe. No ENGINE/CHARSET.
--   crm_review_settings.review_links      JSON list of {key,label,url,source}; empty = only review_url is used
--   crm_review_settings.balance_mode      single | rotate | fewest_reviews
--   crm_review_settings.widget_layout     list | grid | carousel | badge
--   crm_review_settings.widget_sources    comma list of review sources the widget shows ('' = all)
--   crm_review_settings.widget_max        most reviews the widget shows (1-30)
--   crm_review_settings.negative_max_rating  ratings at or under this need a personal response
--   crm_review_requests.link_key/link_url the link this request was given (reminders reuse it)
ALTER TABLE crm_review_settings ADD COLUMN review_links TEXT NULL;
ALTER TABLE crm_review_settings ADD COLUMN balance_mode VARCHAR(16) NOT NULL DEFAULT 'single';
ALTER TABLE crm_review_settings ADD COLUMN widget_layout VARCHAR(10) NOT NULL DEFAULT 'list';
ALTER TABLE crm_review_settings ADD COLUMN widget_sources VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE crm_review_settings ADD COLUMN widget_max TINYINT NOT NULL DEFAULT 12;
ALTER TABLE crm_review_settings ADD COLUMN negative_max_rating TINYINT NOT NULL DEFAULT 2;
ALTER TABLE crm_review_requests ADD COLUMN link_key VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_review_requests ADD COLUMN link_url VARCHAR(1000) NOT NULL DEFAULT '';
