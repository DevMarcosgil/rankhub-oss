-- resumable
-- CompanyCam completion, part 2 (2026-11-29): the two register rows that had no code anywhere —
-- 360 photos and Dual Video Mode. Additive and idempotent: one ADD COLUMN per statement (the runner
-- skips a column that already exists). MySQL 8 and MariaDB 10.11.
--   field_photos.projection  'equirect' for a spherical (360) photo; NULL for an ordinary photo.
--                            Set by the ingest detector (GPano XMP, or a known 360 camera at 2:1)
--                            or by the client that knows (the iOS app's import). Read by the web
--                            360 viewer (public/field-360.js).
--   field_photos.pair_id     a UUID shared by exactly the two clips of one dual-video recording
--                            (front + rear). Not the before/after pair table: those pair two
--                            stills of a job; these pair two videos of one moment.
--   field_photos.pair_role   'front' or 'rear' — which camera of the pair this row is.
ALTER TABLE field_photos ADD COLUMN projection VARCHAR(16) NULL;
ALTER TABLE field_photos ADD COLUMN pair_id VARCHAR(36) NULL;
ALTER TABLE field_photos ADD COLUMN pair_role VARCHAR(8) NULL;
ALTER TABLE field_photos ADD INDEX idx_field_photos_pair (workspace_id, project_id, pair_id);
