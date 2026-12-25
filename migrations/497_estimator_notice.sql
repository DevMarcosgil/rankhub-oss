-- resumable
-- Instant Estimator public notice, print suppression, and the optional measure hand-off (2026-11-17).
-- Additive and replay-safe: one ADD COLUMN per statement. The runner skips a column that already exists.
-- Every default leaves an existing link behaving as it did. Nothing is seeded. No price, rate or warranty term is stored here.
--
-- field_estimators
--   notice_text      plain text the owner types. Shown above the teaser and the result cards. NULL or blank shows nothing.
--   no_print         0 = printing is unchanged. 1 = a printed page hides the estimate and shows print_text only.
--   print_text       the owner's text for that printed page. NULL or blank stays blank.
--   auto_measure     0 = off. 1 = this link may queue a measure from the pin when the lead has no roof area.
--                    ESTIMATOR_AUTO_MEASURE must also be on, and auto_daily_cap must be above 0.
--   pending_text     plain text the homeowner sees in place of the usual no-price sentence, when the owner typed it.
--   auto_daily_cap   how many of those measures this link may start per UTC day. NULL or 0 means off.
-- field_estimator_submissions.auto_requested
--   1 after a measure was queued for that submission. Counts toward the daily cap. Default 0.
ALTER TABLE field_estimators ADD COLUMN notice_text TEXT NULL;
ALTER TABLE field_estimators ADD COLUMN no_print TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN print_text TEXT NULL;
ALTER TABLE field_estimators ADD COLUMN auto_measure TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN pending_text TEXT NULL;
ALTER TABLE field_estimators ADD COLUMN auto_daily_cap SMALLINT UNSIGNED NULL;
ALTER TABLE field_estimator_submissions ADD COLUMN auto_requested TINYINT(1) NOT NULL DEFAULT 0;
