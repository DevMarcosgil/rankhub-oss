-- resumable
-- GHL parity W8.6 (events: registrations, D-A5-103 and D-A5-106). Additive: one new table.
--   crm_event_registrations   one person's sign-up for one event: the contact it made or matched, the ticket, how many people it covers
--                             (attendees), and when. A free sign-up only; a paid ticket needs a payment key first. One row per
--                             (event, contact): a repeat sign-up is a success with no second row.
CREATE TABLE IF NOT EXISTS crm_event_registrations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  event_id BIGINT NOT NULL,
  ticket_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  attendees INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_event_regs_event (workspace_id, project_id, event_id, created_at),
  INDEX idx_crm_event_regs_contact (workspace_id, project_id, contact_id),
  INDEX idx_crm_event_regs_ticket (ticket_id),
  UNIQUE KEY uq_crm_event_regs_event_contact (event_id, contact_id)
);
