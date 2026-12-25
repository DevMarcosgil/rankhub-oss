-- resumable
-- ROS job requests stay separate from approved proposal revisions and posted invoices.
CREATE TABLE IF NOT EXISTS ros_job_change_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NOT NULL,
  description VARCHAR(300) NOT NULL,
  reason VARCHAR(150) NOT NULL,
  amount_cents BIGINT UNSIGNED NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending_approval',
  created_by BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ros_change_retry (workspace_id, project_id, created_by, request_id),
  KEY ros_change_job (workspace_id, project_id, job_id, id)
) ENGINE=InnoDB;

-- A follow-up is an internal record. No message, charge or scheduled job is created.
CREATE TABLE IF NOT EXISTS ros_service_followups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  kind ENUM('plan','reminder') NOT NULL,
  title VARCHAR(120) NOT NULL,
  cadence VARCHAR(16) NULL,
  interval_months TINYINT UNSIGNED NULL,
  due_date DATE NOT NULL,
  price_cents BIGINT UNSIGNED NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_by BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ros_followup_retry (workspace_id, project_id, created_by, request_id),
  KEY ros_followup_due (workspace_id, project_id, kind, active, due_date, id),
  KEY ros_followup_contact (workspace_id, project_id, customer_id, job_id)
) ENGINE=InnoDB;
