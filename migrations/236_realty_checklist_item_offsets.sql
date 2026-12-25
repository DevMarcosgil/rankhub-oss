-- 236_realty_checklist_item_offsets.sql (Property Management RF7 review fix, 2026-10-12): a checklist on a job keeps the
-- days-before offsets it was copied with, so editing the template (a deleted or moved row, a changed offset) never re-dates
-- or un-dates a punch list already on a job (src/field/store.js addChecklistToJob and datePunchList). No backfill: 221
-- (the template offsets) ships in the same branch, so no job holds a dated copy made before this column.
-- resumable
-- field_checklist_items.offset_days   days before the job's anchor_on, copied from the template item; NULL = undated
-- One ADD per statement: the runner skips a column already there, so a replay is safe. No CHARACTER SET or COLLATE here
ALTER TABLE field_checklist_items ADD COLUMN offset_days INT NULL;
