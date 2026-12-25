-- 915_proposal_trash.sql (Proposal Trash, 2026-12-20, Marcos's order)
-- Proposals get the job Trash treatment: a deleted_at (the trash date), the status the proposal
-- carried when it was trashed (status_before_trash, so a restore returns it exactly — except a
-- proposal voided on its way into the trash, which restores as voided), and the new 'voided'
-- status itself (a plain VARCHAR value, no column change: field_proposals.status is VARCHAR(10)).
-- A trashed proposal is permanently deleted 30 days after its own deleted_at by the hourly
-- sweep (src/field/trash-purge.js), through the same guarded purge the Trash page's
-- "Delete permanently" uses. Additive + idempotent (the runner tolerates an applied ADD COLUMN).

ALTER TABLE field_proposals ADD COLUMN deleted_at DATETIME(3) NULL;
ALTER TABLE field_proposals ADD COLUMN status_before_trash VARCHAR(10) NULL;
ALTER TABLE field_proposals ADD INDEX idx_field_proposals_trash (workspace_id, project_id, deleted_at);
