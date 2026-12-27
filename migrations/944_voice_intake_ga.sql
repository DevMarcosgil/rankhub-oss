-- 944 (G-08 Voice Intake GA, 2026-12-27): close the AI Receptionist's GA gaps on the migration-525 tables.
-- Additive + idempotent only; nothing existing is renamed, retyped or dropped.
--   field_receptionist_settings gains the GA configuration:
--     language_mode       'en' | 'es' | 'bilingual' — which language(s) the answer speaks; the mandatory
--                         AI-disclosure line itself is fixed copy in code (src/field/receptionist.js),
--                         never owner-editable, so it needs no column.
--     greeting_es         the owner's Spanish greeting (blank = the stock Spanish greeting in code).
--     voice_es            the Spanish Polly voice; EN and ES voices are separate columns so an English
--                         voice can never end up reading Spanish text.
--     callback_booking    when on, a completed intake books a callback on the field calendar.
--     callback_within_hours  the promised callback window the slot picker works inside.
--     escalation_number   where an emergency intake is escalated to a human (blank = transfer number).
--   field_receptionist_calls gains the per-call GA record:
--     language            the caller's detected language ('en' | 'es').
--     intent              'general' | 'emergency' | 'payment' | 'complaint' from classifyIntake.
--     human_gate          1 when a human must handle it (emergency, payment, complaint) — the AI never
--                         takes payment details or answers a complaint.
--     escalated           1 when the intake was flagged as an emergency escalation for a human.
--     appointment_id      the field_calendar_events row booked as this call's callback (NULL = none).
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS language_mode VARCHAR(12) NOT NULL DEFAULT 'en';
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS greeting_es VARCHAR(600) NOT NULL DEFAULT '';
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS voice_es VARCHAR(40) NOT NULL DEFAULT 'Polly.Lupe';
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS callback_booking TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS callback_within_hours INT NOT NULL DEFAULT 24;
ALTER TABLE field_receptionist_settings ADD COLUMN IF NOT EXISTS escalation_number VARCHAR(24) NOT NULL DEFAULT '';
ALTER TABLE field_receptionist_calls ADD COLUMN IF NOT EXISTS language VARCHAR(8) NOT NULL DEFAULT 'en';
ALTER TABLE field_receptionist_calls ADD COLUMN IF NOT EXISTS intent VARCHAR(24) NOT NULL DEFAULT 'general';
ALTER TABLE field_receptionist_calls ADD COLUMN IF NOT EXISTS human_gate TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_receptionist_calls ADD COLUMN IF NOT EXISTS escalated TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_receptionist_calls ADD COLUMN IF NOT EXISTS appointment_id BIGINT NULL;
