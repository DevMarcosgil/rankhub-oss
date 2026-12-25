-- resumable
-- Extra contacts on a job (Roofr RX-w1-41, RX-w5-17; 2026-11-23). Additive. The job's primary customer stays
-- field_jobs.contact_id; this table holds the others (an insurance adjuster, a supplier, a crew lead, a cosigner) with a
-- free label. The contact's type comes from crm_contact_profile.contact_type. Nothing is seeded.
-- An automation email step can address the job's contacts by type through this table. Nothing is sent by this table.
CREATE TABLE IF NOT EXISTS field_job_contacts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  label VARCHAR(60) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_job_contacts (job_id, contact_id),
  INDEX idx_field_job_contacts (workspace_id, project_id, job_id)
);
