-- resumable
-- GHL parity lane B (D-A2-098): blocked nights imported from another platform's calendar export (.ics text pasted or uploaded by
-- staff; nothing is fetched from another site). Additive: two nullable columns and one index on the existing blocked-dates table.
-- Existing rows keep NULL (typed by staff). Read and written only while CRM_RENTAL_ICS_IMPORT=1.
--   crm_rental_blocks.source   NULL = typed by staff, 'ics' = imported from a calendar file
--   crm_rental_blocks.ext_uid  the event UID in that file, so importing the same file again updates the block instead of adding one
ALTER TABLE crm_rental_blocks ADD COLUMN source VARCHAR(16) NULL;
ALTER TABLE crm_rental_blocks ADD COLUMN ext_uid VARCHAR(255) NULL;
ALTER TABLE crm_rental_blocks ADD INDEX idx_crm_rental_blocks_ext (workspace_id, listing_id, ext_uid(100));
