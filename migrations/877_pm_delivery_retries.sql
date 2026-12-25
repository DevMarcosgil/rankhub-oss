-- resumable
-- Immutable owner decisions. One outbox request per terminal failed attempt.
CREATE TABLE IF NOT EXISTS pm_delivery_retries (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  subscription_id BIGINT NOT NULL,
  delivery_id BIGINT NOT NULL,
  event_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  requested_by INT NOT NULL,
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY pm_retry_source (workspace_id,project_id,delivery_id),
  KEY pm_retry_subscription (workspace_id,project_id,subscription_id,event_id)
) ENGINE=InnoDB;
