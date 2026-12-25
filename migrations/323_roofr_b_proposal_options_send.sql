-- resumable
-- Roofr re-audit 2026-10-30, lane B (rows RF-04, RF-05, RF-06, RF-12): proposal option edits, multi-select, upgrades, and
-- sending a proposal by email or text. Additive only: one ADD COLUMN per statement (the runner skips a column that already
-- exists), so a replay after a crash is safe. MySQL 8 and MariaDB 10.11.
--   field_proposals.option_edits     JSON. What the editor changed on top of the template: per option the profit type
--                                    (margin | markup), the option rate, per-line rate / linked / show / section, added
--                                    options (copies of a template option with their own label and rate) and upgrades.
--                                    NULL = priced exactly as before this migration (proportional share of the template price).
--   field_proposals.multi_select     1 = the customer may pick several options on the proposal page (default 0: one).
--   field_proposals.chosen_options   JSON list of the option keys the customer signed (chosen_option keeps the first one).
--   field_proposals.chosen_upgrades  JSON { <option key>: [upgrade ids] } the customer ticked when signing.
--   field_proposals.emailed_at / texted_at   first time the proposal was sent by email / by text from the proposal page.
--   field_proposal_sends             one row per send: the crm_messages row that carries the email or text (its status
--                                    is the delivery state), the destination and who pressed Send.
ALTER TABLE field_proposals ADD COLUMN option_edits JSON NULL;
ALTER TABLE field_proposals ADD COLUMN multi_select TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_proposals ADD COLUMN chosen_options JSON NULL;
ALTER TABLE field_proposals ADD COLUMN chosen_upgrades JSON NULL;
ALTER TABLE field_proposals ADD COLUMN emailed_at DATETIME(3) NULL;
ALTER TABLE field_proposals ADD COLUMN texted_at DATETIME(3) NULL;
CREATE TABLE IF NOT EXISTS field_proposal_sends (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  proposal_id BIGINT NOT NULL,
  channel VARCHAR(8) NOT NULL,
  message_id BIGINT NULL,
  destination VARCHAR(254) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_proposal_sends (workspace_id, proposal_id, id)
);
