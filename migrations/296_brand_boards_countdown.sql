-- resumable
-- GHL parity lane 12 (2026-10-19), Brand boards and countdown timers. Additive.
--   crm_brand_boards     a design kit: title, status (draft | active | archived), logo, colours and fonts (JSON). One board per
--                        project may be the default; emails built in RankHub use the default board colours, font and logo.
--   crm_brand_voice      the project brand voice (tone, audience, words to use and avoid) that AI drafts are told to follow.
--   crm_countdown_timers a saved timer: fixed date, time from first view, or repeating; its look; and the public token that the
--                        image (/cd/<token>.gif) and the page script (/cd/<token>.js) use. The token only reads this timer.
--   crm_countdown_views  the first time one viewer (an email message or a page visitor) saw a from-first-view timer.
CREATE TABLE IF NOT EXISTS crm_brand_boards (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(120) NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'draft',
  is_default TINYINT NOT NULL DEFAULT 0,
  logo_url VARCHAR(500) NOT NULL DEFAULT '',
  logo_alt VARCHAR(120) NOT NULL DEFAULT '',
  colors VARCHAR(1500) NOT NULL DEFAULT '{}',
  fonts VARCHAR(500) NOT NULL DEFAULT '{}',
  button_radius INT NOT NULL DEFAULT 6,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_brand_boards (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_brand_voice (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL PRIMARY KEY,
  tone VARCHAR(200) NOT NULL DEFAULT '',
  audience VARCHAR(300) NOT NULL DEFAULT '',
  use_words VARCHAR(500) NOT NULL DEFAULT '',
  avoid_words VARCHAR(500) NOT NULL DEFAULT '',
  notes VARCHAR(1000) NOT NULL DEFAULT '',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS crm_countdown_timers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  token CHAR(32) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  ends_at DATETIME NULL,
  duration_min INT NULL,
  recur_unit VARCHAR(4) NOT NULL DEFAULT '',
  recur_time CHAR(5) NOT NULL DEFAULT '',
  recur_dow TINYINT NULL,
  tz VARCHAR(40) NOT NULL DEFAULT 'America/New_York',
  width INT NOT NULL DEFAULT 480,
  bg_color CHAR(7) NOT NULL DEFAULT '#1f2937',
  text_color CHAR(7) NOT NULL DEFAULT '#ffffff',
  label_color CHAR(7) NOT NULL DEFAULT '#9ca3af',
  show_days TINYINT NOT NULL DEFAULT 1,
  expired_text VARCHAR(24) NOT NULL DEFAULT 'Offer ended',
  archived_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_countdown_token (token),
  INDEX idx_crm_countdown (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS crm_countdown_views (
  timer_id BIGINT NOT NULL,
  viewer_key CHAR(32) NOT NULL,
  workspace_id INT NOT NULL,
  first_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (timer_id, viewer_key),
  INDEX idx_crm_countdown_views (workspace_id, timer_id)
);
