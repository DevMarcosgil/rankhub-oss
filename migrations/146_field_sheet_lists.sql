-- 146_field_sheet_lists.sql (sheet-dropdowns-2026-10-07): the Roofing Books' dropdown lists, mirrored into RankHub.
-- resumable
-- field_sync_settings.lists     JSON: per mapped tab, per app field, the sheet's data-validation list
--                               ({ "master": { "company": { "values": [...], "strict": true }, ... }, "ap": { "supplier": ... } }).
--                               Read from the sheet on every pull (and the dry run); the job forms render these as the
--                               same dropdowns the sheet has, the store refuses a value a strict list rejects, and the
--                               push holds instead of writing one. NULL until the first read.
-- field_sync_settings.lists_at  when the lists were last read.
-- One ADD COLUMN per statement: the runner skips one already applied, so a replay is safe.
ALTER TABLE field_sync_settings ADD COLUMN lists TEXT NULL;
ALTER TABLE field_sync_settings ADD COLUMN lists_at DATETIME(3) NULL;
