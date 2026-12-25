-- resumable
-- Roofr lane 1 (2026-10-17): measure to proposal, no retyping. Additive only: one ADD COLUMN per statement (the runner skips a
-- column that already exists), so a replay after a crash is safe. MySQL 8 and MariaDB 10.11.
--   field_proposals.waste_pct        the waste % the proposal prices material quantities with. A new proposal starts with its
--                                    measure's recommended waste (field_measures.waste_pct_recommended); the user can override
--                                    it or clear it. NULL = each catalog item keeps its own waste %, as before this migration.
--   field_measures.parent_measure_id the final measure a draft was copied from ("Edit a final measure"). NULL for every
--                                    measure that was started fresh. A copy is always accuracy 'unverified'.
ALTER TABLE field_proposals ADD COLUMN waste_pct DECIMAL(5,2) NULL;
ALTER TABLE field_measures ADD COLUMN parent_measure_id BIGINT NULL;
