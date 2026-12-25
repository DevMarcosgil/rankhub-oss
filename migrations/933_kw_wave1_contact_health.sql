-- KW Wave 1 F1 (Dec 24, 2026): cached database-health score on the contact.
-- health_score is a cache written by src/crm/health.js (nightly job + the
-- contacts page recompute action); NULL means "not scored yet". The rules
-- themselves live in src/crm/health-rules.js and are the single source of
-- truth — this column never feeds a decision, it only speeds up the list.
-- Additive + idempotent.
ALTER TABLE crm_contacts ADD COLUMN health_score SMALLINT NULL;
ALTER TABLE crm_contacts ADD COLUMN health_computed_at DATETIME(3) NULL;
ALTER TABLE crm_contacts ADD INDEX idx_crm_contacts_health (workspace_id, project_id, health_score);
