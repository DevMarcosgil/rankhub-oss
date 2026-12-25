-- Gap-closure lane 4 (2026-10-01): report snapshots + compare period, competitor sitemap diffs,
-- YouTube channel tracking, weekly social recommendations.

-- G110: owner-only widgets are rendered by the owner and stored per share token; the public link reads this.
CREATE TABLE IF NOT EXISTS report_snapshots (
  id INT AUTO_INCREMENT PRIMARY KEY,
  report_id INT NOT NULL,
  share_token CHAR(48) NOT NULL,
  widgets JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_report_snapshots (report_id, share_token, id)
);

-- G106: report-wide "Compare to" period ('none' | 'previous' | 'year').
ALTER TABLE reports ADD COLUMN compare_to VARCHAR(8) NOT NULL DEFAULT 'none';

-- G53: every URL seen in a watched competitor's sitemap, first-seen date = the alert.
CREATE TABLE IF NOT EXISTS competitor_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  url VARCHAR(1000) NOT NULL,
  url_hash CHAR(64) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'page',
  lastmod VARCHAR(40) NULL,
  baseline TINYINT NOT NULL DEFAULT 0,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_competitor_page (project_id, url_hash),
  INDEX idx_competitor_pages_seen (project_id, first_seen)
);

CREATE TABLE IF NOT EXISTS competitor_sitemap_runs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  sitemaps INT NOT NULL DEFAULT 0,
  urls INT NOT NULL DEFAULT 0,
  new_urls INT NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  ran_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sitemap_runs (project_id, domain, id)
);

-- G105: YouTube channels we track (ours or competitors) and one stats row per run.
CREATE TABLE IF NOT EXISTS youtube_channels (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  channel_ref VARCHAR(191) NOT NULL,
  channel_id VARCHAR(64) NULL,
  title VARCHAR(255) NULL,
  ours TINYINT NOT NULL DEFAULT 0,
  added_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_youtube_channel (project_id, channel_ref)
);

CREATE TABLE IF NOT EXISTS youtube_channel_stats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  channel_ref_id INT NOT NULL,
  subscribers BIGINT NULL,
  subscribers_hidden TINYINT NOT NULL DEFAULT 0,
  videos BIGINT NULL,
  views BIGINT NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_youtube_stats (channel_ref_id, id)
);

-- G107: one AI recommendation note per project per ISO week.
CREATE TABLE IF NOT EXISTS social_recommendations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  project_id INT NOT NULL,
  week CHAR(8) NOT NULL,
  posts_read INT NOT NULL DEFAULT 0,
  body TEXT NULL,
  note VARCHAR(500) NULL,
  model VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_social_reco (project_id, week)
);
