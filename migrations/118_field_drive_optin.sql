-- resumable
-- 118_field_drive_optin.sql (r10 drive track, 2026-10-05, BUG-001). The Jobs Drive mirrors (photos, documents,
-- signed proposals) now copy into the shared "02 Project Bids and Completed Work" folder only for a project that
-- opted in: field_workspace_kv row k='drive_mirror.project.<projectId>' v='1' (no row = off; owners and admins switch
-- it in Company settings > Drive, src/field/drive-gate.js). No new table or column.
-- acmeroofing.example (live project 2) is turned on here so live CRR keeps copying exactly as before. INSERT IGNORE:
-- safe to replay, and a CRR switch an owner later turned off stays off.
INSERT IGNORE INTO field_workspace_kv (workspace_id, k, v)
  SELECT workspace_id, CONCAT('drive_mirror.project.', id), '1' FROM projects WHERE LOWER(TRIM(domain)) IN ('acmeroofing.example', 'www.acmeroofing.example');
