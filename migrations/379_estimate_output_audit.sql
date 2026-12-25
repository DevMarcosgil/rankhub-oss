-- resumable
-- Estimate output and audit (Part 5). Additive and replay-safe. One ADD COLUMN per statement.
--   parent_estimate_id  the locked estimate this revision was copied from (null on an original)
--   root_estimate_id    the original at the top of that revision tree (null on an original)
--   audit_rules         which checks are off, a typed waste percent, a typed unit-materials ceiling, and checked-off findings
-- The optimistic-lock column `revision` is unchanged. Money stays integer cents inside the JSON documents.
ALTER TABLE field_estimates ADD COLUMN parent_estimate_id BIGINT NULL;
ALTER TABLE field_estimates ADD COLUMN root_estimate_id BIGINT NULL;
ALTER TABLE field_estimates ADD COLUMN audit_rules JSON NULL;
