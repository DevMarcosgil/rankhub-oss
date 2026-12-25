-- resumable
-- GHL parity W8.7 (events: manual check-in of a registration, D-A5-104). Additive: two nullable columns on an existing table.
--   checked_in_at   when staff checked the person in (NULL = not yet). Set and cleared only by an owner or admin in a session.
--   checked_in_by   the user who checked the person in, for the audit trail.
ALTER TABLE crm_event_registrations ADD COLUMN checked_in_at DATETIME(3) NULL;
ALTER TABLE crm_event_registrations ADD COLUMN checked_in_by INT NULL;
