-- resumable
-- CRM Deals (GHL docs backtest GHLD-09/10/11): a deal's own page. Additive and replay-safe; no existing row is rewritten, so every
-- deal stays unassigned and no note or task is relinked.
--   crm_opportunities.close_date   the date the deal is expected to close (or did), typed on the deal page; NULL = none
--   crm_notes.opportunity_id       a note written on a deal's page (it also stays on the deal's contact); NULL = a contact note
--   crm_tasks.opportunity_id       a task made on a deal's page (an ordinary task, also on the Tasks page); NULL = none
-- crm_opportunities.assignee_id (the owner) has existed since migration 051.
ALTER TABLE crm_opportunities ADD COLUMN close_date DATE NULL;
ALTER TABLE crm_notes ADD COLUMN opportunity_id BIGINT NULL;
ALTER TABLE crm_notes ADD INDEX idx_crm_notes_opp (workspace_id, opportunity_id, id);
ALTER TABLE crm_tasks ADD COLUMN opportunity_id BIGINT NULL;
ALTER TABLE crm_tasks ADD INDEX idx_crm_tasks_opp (workspace_id, opportunity_id);
