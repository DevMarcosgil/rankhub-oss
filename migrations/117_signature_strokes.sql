-- resumable
-- 117_signature_strokes.sql (OSS track, 2026-10-05): the signature pad (signature_pad 5.1.4, vendored) sends the pen
-- strokes it drew (points with x, y, time and pressure) next to the PNG. They are kept beside the PNG in the same
-- field_signatures row (already scoped by workspace_id + project_id) for the audit trail: they show the signature was
-- drawn, in what order and how fast, which a pasted image cannot. NULL for signatures taken before this migration or
-- by a client that sent no strokes. Written once by signDocument (src/field/signatures.js), never modified.
ALTER TABLE field_signatures ADD COLUMN strokes MEDIUMTEXT NULL;
