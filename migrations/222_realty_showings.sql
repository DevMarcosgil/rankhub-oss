-- 222_realty_showings.sql (Property Management RF7, 2026-10-12): showings and open houses, their feedback, and the
-- seller's showing card. Spec: Data model row "222_realty_showings", routes 14 and 22, Flow 3. Every showing is a
-- crm_appointments row (migrations/072_crm_calendars.sql) booked on a calendar, so appointment_id is always set and the
-- UNIQUE key makes a replayed booking one showing. The seller card is a pm_portal_links row (migration 220) of kind
-- 'seller'; property_id says which listing it shows (0 for the tenant and owner kinds).
-- resumable
-- rf_showings.kind                 showing | open_house
-- rf_showings.status               requested | approved | declined | done | canceled
-- rf_showings.starts_at / ends_at  UTC, copied from the appointment
-- rf_showings.agent_name           the buyer's agent as typed or from the picked contact; never a phone or email
-- rf_showings.seller_note          the seller's note with an answer (staff only, never shown back on the card)
-- rf_showing_feedback.rating       1-5 or NULL; price_view low | fair | high or NULL; submission_id stays NULL until a feedback form exists
-- No code column anywhere (spec decision 9). No CHARACTER SET or COLLATE here. Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS rf_showings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  appointment_id BIGINT NOT NULL DEFAULT 0,
  kind VARCHAR(12) NOT NULL DEFAULT 'showing',
  starts_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NOT NULL,
  agent_name VARCHAR(120) NOT NULL DEFAULT '',
  agent_contact_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'requested',
  seller_decided_at DATETIME(3) NULL,
  seller_note VARCHAR(300) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  revision INT NOT NULL DEFAULT 1,
  UNIQUE KEY uq_rf_showings_appt (project_id, appointment_id, kind),
  INDEX idx_rf_showings_property (project_id, property_id, starts_at)
);
CREATE TABLE IF NOT EXISTS rf_showing_feedback (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  showing_id BIGINT NOT NULL,
  submission_id BIGINT NULL,
  rating TINYINT NULL,
  price_view VARCHAR(12) NULL,
  note TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_rf_feedback_showing (showing_id, id)
);
ALTER TABLE pm_portal_links ADD COLUMN property_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pm_portal_links ADD INDEX idx_pm_portal_property (project_id, kind, property_id, revoked_at);
