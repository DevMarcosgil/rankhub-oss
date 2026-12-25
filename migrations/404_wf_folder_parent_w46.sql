-- resumable
-- 404_wf_folder_parent_w46.sql (GHL parity W4.6, row GHL-388). Additive only, one ADD COLUMN.
-- crm_workflow_folders.parent_id: the folder this one sits inside (NULL = top level). Used only when CRM_WORKFLOW_NESTED_FOLDERS=1.
-- The folder's name stays the full path ("Leads / Hot"), so workflows keep their folder text and every existing lookup still works.
ALTER TABLE crm_workflow_folders ADD COLUMN IF NOT EXISTS parent_id BIGINT NULL;
