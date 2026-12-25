-- resumable
-- GoHighLevel parity W5.2 (form analytics, form mail drafts). Additive and replay-safe: two new tables, nothing existing is touched.
-- (370 is taken by lane W4.2.) No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_form_events   anonymous page events of the public form: a random per-page-load id, what happened (view, start, step, submit) and the step number.
--                     No name, email, answer, IP address or cookie is stored. The unique key makes a repeat of the same event a no-op, so counts are distinct page loads.
--   crm_form_outbox   what a submission would send: a notice to the addresses the owner listed and the visitor auto-reply. Rows are DRAFTS; nothing here
--                     is sent anywhere until the owner switches outbound sending on (status stays 'draft' or 'blocked' otherwise).

CREATE TABLE IF NOT EXISTS crm_form_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  form_id BIGINT NOT NULL,
  sid CHAR(32) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  step SMALLINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_form_event (form_id, sid, kind, step),
  INDEX idx_crm_form_events_form (form_id, created_at),
  INDEX idx_crm_form_events_ws (workspace_id, created_at)
);

CREATE TABLE IF NOT EXISTS crm_form_outbox (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  form_id BIGINT NOT NULL,
  submission_id BIGINT NULL,
  kind VARCHAR(12) NOT NULL,
  to_email VARCHAR(254) NOT NULL,
  subject VARCHAR(200) NOT NULL,
  body TEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_form_outbox_form (form_id, id),
  INDEX idx_crm_form_outbox_ws (workspace_id, project_id, id)
);
