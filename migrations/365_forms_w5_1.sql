-- resumable
-- GoHighLevel parity W5.1 (forms, surveys and quizzes builder). Additive and replay-safe: new columns that default to NULL and two new tables;
-- no existing row is rewritten. One ADD COLUMN per statement (the runner skips a column or key that already exists). No CHARACTER SET / COLLATE.
-- MySQL 8 and MariaDB 10.11.
--   crm_forms.settings            JSON: theme, button style, custom CSS, image layout, progress bar, one question per slide, sticky contact,
--                                 time zone capture, save progress, before/after messages, quiz result mode, categories and result field map
--   crm_forms.opens_at/closes_at  availability window, UTC; enforced on submit by src/crm/store.js capture()
--   crm_submissions.timezone      the visitor's IANA time zone when the form captures it
--   crm_submissions.category_scores  JSON per-category totals of a quiz
--   crm_submissions.outcome       'disqualified' when a skip rule ended the form with a disqualify message; NULL otherwise
--   crm_form_drafts               save progress: only the SHA-256 of the resume token is stored; rows expire
--   crm_form_visitors             sticky contact: only the SHA-256 of the visitor cookie token is stored, with the name, email and phone that visitor typed (prefill shows only that snapshot)

ALTER TABLE crm_forms ADD COLUMN settings JSON NULL;
ALTER TABLE crm_forms ADD COLUMN opens_at DATETIME(3) NULL;
ALTER TABLE crm_forms ADD COLUMN closes_at DATETIME(3) NULL;

ALTER TABLE crm_submissions ADD COLUMN timezone VARCHAR(64) NULL;
ALTER TABLE crm_submissions ADD COLUMN category_scores JSON NULL;
ALTER TABLE crm_submissions ADD COLUMN outcome VARCHAR(16) NULL;

CREATE TABLE IF NOT EXISTS crm_form_drafts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  form_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  answers JSON NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_form_draft_token (token_hash),
  INDEX idx_crm_form_drafts_form (form_id, expires_at),
  INDEX idx_crm_form_drafts_exp (expires_at)
);

CREATE TABLE IF NOT EXISTS crm_form_visitors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  contact_id BIGINT NOT NULL,
  snapshot JSON NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_form_visitor_token (token_hash),
  INDEX idx_crm_form_visitors_contact (contact_id),
  INDEX idx_crm_form_visitors_exp (expires_at)
);
