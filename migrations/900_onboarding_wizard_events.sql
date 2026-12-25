-- Day 1 onboarding instrumentation (Dec 20, 2026): one row per setup-wizard
-- step view / save (done) / skip / dismiss, so funnel drop-off is visible from
-- the first real user onward. Written best-effort by
-- src/saas/onboarding-wizard.js recordWizardEvent -- a missing table or a
-- failed insert never breaks setup. Tenant-scoped by workspace_id +
-- project_id like onboarding_wizard (migration 808).
CREATE TABLE IF NOT EXISTS onboarding_wizard_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  step_key VARCHAR(32) NULL,
  event VARCHAR(16) NOT NULL,
  shell VARCHAR(16) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_wizard_events_ws (workspace_id, project_id, created_at),
  INDEX idx_wizard_events_step (step_key, event, created_at)
) ENGINE=InnoDB;
