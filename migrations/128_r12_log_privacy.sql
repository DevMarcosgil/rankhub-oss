-- resumable
-- 128_r12_log_privacy.sql (r12 track 1, log privacy, 2026-10-06). PR #122 residual: the Job Log lines written when a
-- commission is computed, changes status or is removed carry the amount ("Commission for <rep> ...: $X"), so anyone
-- with money.view and access to the job read every rep's commission there. These two columns say whose commission a
-- line is about, so src/field/log-privacy.js can show the amount only to that rep, owner/admin and money.edit.
-- field_log.commission_id: the field_commissions row the line was written for (NULL for every other line; a removed
--   commission's id stays as history).
-- field_log.subject_worker_id: the rep's field_workers row (NULL = a free-text rep with no worker, or a legacy line that
--   could not be matched; both are shown with the amount hidden to everyone except owner/admin/money.edit: fail closed).
-- Backfill: an existing kind='commission' line is matched by its job and the rep name it starts with ("Commission for
-- <name> on plan ..." or "Commission for <name> ($..."), compared case- and byte-exact, and only when exactly one
-- worker of the project carries that name. Re-running is harmless (it only fills NULLs). A legacy line keeps
-- commission_id NULL: a removed commission's row is gone, so a name match could point a line at the wrong commission,
-- and access never depends on commission_id (only on subject_worker_id). Additive only; one ADD COLUMN
-- per statement (ER_DUP_FIELDNAME / ER_DUP_KEYNAME on a re-run are skipped by the migrator). MySQL 8 and MariaDB 10.11.
ALTER TABLE field_log ADD COLUMN commission_id BIGINT NULL;
ALTER TABLE field_log ADD COLUMN subject_worker_id BIGINT NULL;
ALTER TABLE field_log ADD INDEX idx_field_log_subject (subject_worker_id);
ALTER TABLE field_log ADD INDEX idx_field_log_commission (commission_id);
UPDATE field_log l SET l.subject_worker_id = (
  SELECT MIN(w.id) FROM field_workers w
  WHERE w.workspace_id = l.workspace_id AND w.project_id = l.project_id AND CHAR_LENGTH(w.name) > 0
    AND CAST(SUBSTRING(l.said, 16, CHAR_LENGTH(w.name)) AS BINARY) = CAST(w.name AS BINARY)
    AND (SUBSTRING(l.said, 16 + CHAR_LENGTH(w.name), 10) = ' on plan "' OR SUBSTRING(l.said, 16 + CHAR_LENGTH(w.name), 3) = ' ($' OR SUBSTRING(l.said, 16 + CHAR_LENGTH(w.name), 4) = ' (-$')
  HAVING COUNT(*) = 1
) WHERE l.kind = 'commission' AND l.subject_worker_id IS NULL AND l.said LIKE 'Commission for %';
