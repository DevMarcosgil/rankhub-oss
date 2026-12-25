-- 221_realty_listing_prep.sql (Property Management RF7, 2026-10-12): a punch list dated back from the list day.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "221_realty_listing_prep"
-- (field_checklist_template_items is migrations/088_field_checklists.sql:17, field_checklist_items :36, field_jobs 079).
-- resumable
-- field_checklist_template_items.offset_days   days before the job's anchor date, NULL = an undated item, negative = after it
-- field_checklist_items.due_on                 the job's anchor_on minus the template item's offset, NULL = undated
-- field_jobs.anchor_on                         the date the offsets count back from: the list date (RF7), later the contract date or the move-out date
-- field_checklist_items.disposition            fix | disclose | price_in for a pre-listing finding, NULL = not triaged
-- One ADD per statement: the runner skips a column already there, so a replay is safe. No CHARACTER SET or COLLATE here
ALTER TABLE field_checklist_template_items ADD COLUMN offset_days INT NULL;
ALTER TABLE field_checklist_items ADD COLUMN due_on DATE NULL;
ALTER TABLE field_jobs ADD COLUMN anchor_on DATE NULL;
ALTER TABLE field_checklist_items ADD COLUMN disposition VARCHAR(12) NULL;
