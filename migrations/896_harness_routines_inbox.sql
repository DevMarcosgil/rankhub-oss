-- 896_harness_routines_inbox.sql (Harness Routines Inbox & Reply-to-Task, 2026-12-19)
-- Migration number: 896 (890-891 W7 Stage 2/3, 892 Shelf v1, 893 Tasks overhaul,
-- 894 Call log job link on main, 895 Shelf v2 in flight).
-- Extends va_routine_findings (migration 815) with owner acknowledgement metadata
-- and linked CRM task conversion metadata so the Routines Inbox can track unread
-- vs acknowledged/done findings and convert any finding reply into a real CRM task.
-- Additive + idempotent.
ALTER TABLE va_routine_findings
  ADD COLUMN IF NOT EXISTS acked_at DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS acked_by_user_id INT NULL,
  ADD COLUMN IF NOT EXISTS task_id BIGINT NULL,
  ADD COLUMN IF NOT EXISTS reply_note VARCHAR(1000) NULL;
