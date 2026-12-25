-- resumable
-- G105: weekly refresh is explicitly enabled per channel; existing tracker rows stay manual by default.
ALTER TABLE youtube_channels ADD COLUMN auto_refresh TINYINT(1) NOT NULL DEFAULT 0 AFTER ours;
