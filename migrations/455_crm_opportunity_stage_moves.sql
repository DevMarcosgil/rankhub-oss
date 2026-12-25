-- resumable
-- GHL parity lane D (GHL-375): a log of stage moves from now on, so the dashboard can count stage-to-stage conversion honestly.
-- Nothing before the log starts is guessed: the widget says the date its counts start from. One row per move; written only with
-- CRM_STAGE_MOVE_LOG=1 by the board, bulk moves, workflows, job sync and the opportunity import. Additive: nothing existing changes.
--   from_stage_id   the stage the opportunity left (NULL if it was not known)
--   source          board | bulk | workflow | job | import
CREATE TABLE IF NOT EXISTS crm_opportunity_stage_moves (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  opportunity_id BIGINT NOT NULL,
  from_stage_id BIGINT NULL,
  to_stage_id BIGINT NOT NULL,
  moved_by INT NULL,
  source VARCHAR(16) NOT NULL DEFAULT '',
  moved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_stage_moves_deal (workspace_id, project_id, opportunity_id, moved_at),
  INDEX idx_crm_stage_moves_time (workspace_id, project_id, moved_at)
);
