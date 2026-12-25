-- GHL lane batch B7 (2026-10-02): review requests (planned -> drafted in the contact's conversation, never sent),
-- request settings (delay, reminders, daily cap), reviews entered by hand or CSV with reply drafts that an owner
-- approves (never posted), and a public review widget. Every row carries workspace_id + project_id.
-- MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL, no functional indexes.
CREATE TABLE IF NOT EXISTS crm_review_settings (
  project_id INT PRIMARY KEY,
  workspace_id INT NOT NULL,
  review_url VARCHAR(1000) NOT NULL DEFAULT '',
  channel VARCHAR(8) NOT NULL DEFAULT 'sms',
  delay_hours INT NOT NULL DEFAULT 2,
  reminder_days INT NOT NULL DEFAULT 3,
  max_reminders INT NOT NULL DEFAULT 1,
  daily_cap INT NOT NULL DEFAULT 20,
  sms_text VARCHAR(600) NOT NULL DEFAULT '',
  email_subject VARCHAR(200) NOT NULL DEFAULT '',
  email_text TEXT NULL,
  widget_token CHAR(32) NOT NULL,
  widget_min_rating TINYINT NOT NULL DEFAULT 4,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_review_widget (widget_token)
);

-- status: planned | drafted | cancelled. reminders counts reminder drafts already prepared.
CREATE TABLE IF NOT EXISTS crm_review_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  channel VARCHAR(8) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'planned',
  due_at DATETIME NOT NULL,
  reminders INT NOT NULL DEFAULT 0,
  last_message_id BIGINT NULL,
  source VARCHAR(20) NOT NULL DEFAULT 'manual',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_review_req (workspace_id, project_id, status, due_at),
  INDEX idx_crm_review_req_contact (workspace_id, contact_id)
);

CREATE TABLE IF NOT EXISTS crm_reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(20) NOT NULL,
  external_id VARCHAR(120) NOT NULL,
  author VARCHAR(160) NOT NULL,
  rating TINYINT NOT NULL,
  body TEXT NOT NULL,
  reviewed_at DATE NOT NULL,
  source_url VARCHAR(1000) NOT NULL DEFAULT '',
  reply_draft TEXT NULL,
  reply_approved_at DATETIME NULL,
  show_in_widget TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_review_ext (project_id, source, external_id),
  INDEX idx_crm_reviews (workspace_id, project_id, reviewed_at)
);
