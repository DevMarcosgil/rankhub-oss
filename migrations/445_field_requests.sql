-- resumable
-- GHL parity lane B (D-A2-135, D-A2-048): customer job requests for Jobs, and the public page that takes them. Additive: two new
-- tables, nothing existing is touched. Read and written only while CRM_FIELD_REQUESTS=1 (the page also needs CRM_FIELD_REQUEST_PAGE=1).
--   field_requests          one request: who asked (name, email, phone), where, which service, what they wrote and when suits them.
--                           source: staff (typed on the Requests page) or page (the public request page). status: open, converted
--                           (job_id is the job it became) or archived (archive_reason from the project's list, archive_note free text).
--                           contact_id is set when the request is turned into a job. request_key makes a double submit store one row.
--   field_request_settings  one row per project: the public page token, whether the page takes requests, its words, accent colour,
--                           section order and service list, and the archive reasons staff pick from.
CREATE TABLE IF NOT EXISTS field_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'staff',
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  name VARCHAR(160) NOT NULL,
  email VARCHAR(254) NULL,
  phone VARCHAR(40) NULL,
  address VARCHAR(300) NULL,
  service VARCHAR(120) NULL,
  details TEXT NULL,
  preferred_times VARCHAR(300) NULL,
  contact_id BIGINT NULL,
  job_id BIGINT NULL,
  archive_reason VARCHAR(120) NULL,
  archive_note VARCHAR(500) NULL,
  request_key CHAR(36) NULL,
  created_by INT NULL,
  handled_by INT NULL,
  handled_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_requests_key (project_id, request_key),
  INDEX idx_field_requests_queue (workspace_id, project_id, status, created_at)
);
CREATE TABLE IF NOT EXISTS field_request_settings (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  page_on TINYINT NOT NULL DEFAULT 0,
  heading VARCHAR(160) NULL,
  intro VARCHAR(1000) NULL,
  accent VARCHAR(7) NULL,
  button_text VARCHAR(40) NULL,
  thanks_text VARCHAR(500) NULL,
  services TEXT NULL,
  sections TEXT NULL,
  archive_reasons TEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_request_settings_token (token)
);
