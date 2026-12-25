-- 530 (2026-11-30): Lead Tracking + Attribution (CRM > Lead Tracking). The measurement layer the
-- marketing surfaces never had: one row per captured lead, classified by source (Google organic,
-- Google Business Profile, directory:<name>, referral, direct, phone_receptionist, other), by town
-- (the CRR service-area towns; other projects get the same classifier over their own addresses) and
-- by channel (call / form / text), linked to the contact / opportunity / job the capture created,
-- with a working status (new -> contacted -> booked / lost).
-- Capture is code-only and best-effort: the public estimator, the public booking pages and the AI
-- Receptionist write here through src/leads/store.js ONLY while CRM_LEAD_TRACKING=1 (default off),
-- and a failed insert never fails the visitor's submission, booking or call. The ref_type/ref_id
-- unique key makes every capture idempotent — a replayed submission, booking or carrier event can
-- never double-count a lead. Additive + idempotent, like every migration.
CREATE TABLE IF NOT EXISTS lead_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source VARCHAR(120) NOT NULL DEFAULT 'direct',
  source_detail VARCHAR(255) NULL,
  town VARCHAR(40) NOT NULL DEFAULT 'other',
  channel VARCHAR(16) NOT NULL DEFAULT 'form',
  status VARCHAR(16) NOT NULL DEFAULT 'new',
  contact_id BIGINT NULL,
  opportunity_id BIGINT NULL,
  job_id BIGINT NULL,
  ref_type VARCHAR(32) NULL,
  ref_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_lead_ref (project_id, ref_type, ref_id),
  KEY idx_lead_scope_time (workspace_id, project_id, created_at)
);
