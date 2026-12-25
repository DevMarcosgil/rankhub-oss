-- GTM Executors Phase 3 (Dec 23, 2026): signal watchers write scored,
-- sourced, contact-mapped rows into gtm_signals (migration 921) — the
-- columns the watcher needs (exactly-once key, contact, score, source,
-- observation time, raw detail) plus the dedupe index. Drafts ride the
-- existing harness_approvals shape (queueApproval, tier 2), so no new
-- table for them. Design: docs/gtm-executors-phase3-design.md.
-- Additive only. (923 belongs to the parallel Phase 2 lane.)
ALTER TABLE gtm_signals ADD COLUMN signal_key VARCHAR(191) NULL;
ALTER TABLE gtm_signals ADD COLUMN contact_id BIGINT NULL;
ALTER TABLE gtm_signals ADD COLUMN score INT NULL;
ALTER TABLE gtm_signals ADD COLUMN source VARCHAR(120) NULL;
ALTER TABLE gtm_signals ADD COLUMN observed_at DATETIME(3) NULL;
ALTER TABLE gtm_signals ADD COLUMN detail JSON NULL;
ALTER TABLE gtm_signals ADD UNIQUE KEY gtm_signal_once (workspace_id, project_id, signal_key);
ALTER TABLE gtm_signals ADD KEY gtm_signal_contact (workspace_id, project_id, contact_id);
