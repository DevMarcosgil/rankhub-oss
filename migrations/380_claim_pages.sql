-- resumable
-- Claim pages: policy dates on the job's claim, and the coverages, assignments, milestones and
-- forms a person types. One ADD COLUMN per statement. Additive only. No price list.
ALTER TABLE field_job_insurance ADD COLUMN policy_effective_on DATE NULL;
ALTER TABLE field_job_insurance ADD COLUMN policy_expires_on DATE NULL;

CREATE TABLE IF NOT EXISTS field_claim_coverages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  coverage_key VARCHAR(8) NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  limit_cents BIGINT NULL,
  deductible_cents BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_claim_coverage (job_id, coverage_key),
  INDEX idx_field_claim_coverages (workspace_id, project_id, job_id)
);

CREATE TABLE IF NOT EXISTS field_claim_assignments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  originator VARCHAR(120) NOT NULL DEFAULT '',
  firm VARCHAR(120) NOT NULL DEFAULT '',
  sent_on DATE NULL,
  received_on DATE NULL,
  status VARCHAR(40) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_claim_assignments (workspace_id, project_id, job_id)
);

CREATE TABLE IF NOT EXISTS field_claim_milestones (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  happened_on DATE NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_claim_milestones (workspace_id, project_id, job_id)
);

CREATE TABLE IF NOT EXISTS field_claim_forms (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  title VARCHAR(120) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  signed_name VARCHAR(120) NOT NULL DEFAULT '',
  signed_on DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_claim_forms (workspace_id, project_id, job_id)
);
