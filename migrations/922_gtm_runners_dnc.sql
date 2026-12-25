-- GTM Executors Phase 1 (Dec 23, 2026): the runner registry, run
-- records and the enrichment claim ledger (src/gtm/runner-store.js), plus
-- the DNC-as-code tables (src/crm/dnc.js). The registry ships behind
-- GTM_RUNNERS (default OFF); the DNC scrub has no flag — it extends the
-- consent gate inside the send path itself. Design:
-- docs/gtm-runners-phase1-design.md. Additive + idempotent.
CREATE TABLE IF NOT EXISTS gtm_runners (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  item_id INT UNSIGNED NOT NULL,
  runner_key VARCHAR(60) NOT NULL,
  mode VARCHAR(10) NOT NULL DEFAULT 'manual',
  config JSON NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_runner_once (workspace_id, project_id, item_id, runner_key),
  KEY gtm_runner_scope (workspace_id, project_id, campaign_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gtm_runner_runs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  runner_id INT UNSIGNED NULL,
  campaign_id INT UNSIGNED NULL,
  item_id INT UNSIGNED NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  runner_key VARCHAR(60) NOT NULL,
  mode VARCHAR(10) NOT NULL,
  dry_run TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'running',
  processed INT NOT NULL DEFAULT 0,
  skipped_done INT NOT NULL DEFAULT 0,
  cost_micro BIGINT NOT NULL DEFAULT 0,
  detail JSON NULL,
  actor_id INT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  KEY gtm_run_item (workspace_id, project_id, item_id, id),
  KEY gtm_run_scope (workspace_id, project_id, campaign_id)
) ENGINE=InnoDB;

-- The claim ledger is also the per-contact run log: one row per contact
-- per workspace+project, forever. The UNIQUE claim_key is the
-- exactly-once mechanism — a re-run cannot claim a completed contact.
CREATE TABLE IF NOT EXISTS gtm_enrich_claims (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  run_id INT UNSIGNED NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NULL,
  claim_key VARCHAR(254) NOT NULL,
  tier VARCHAR(20) NULL,
  source VARCHAR(40) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'claimed',
  cost_micro BIGINT NOT NULL DEFAULT 0,
  result JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY gtm_claim_once (workspace_id, project_id, claim_key),
  KEY gtm_claim_run (run_id)
) ENGINE=InnoDB;

-- DNC-as-code: registry rows are workspace-wide (project_id NULL — a
-- do-not-call number is dead for the whole business); suppression rows
-- are project-scoped. MySQL unique keys treat NULLs as distinct, so the
-- registry dedupe is enforced in src/crm/dnc.js (read-then-insert); the
-- unique key below binds the project-scoped rows.
CREATE TABLE IF NOT EXISTS crm_dnc_entries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  phone_e164 VARCHAR(20) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'registry',
  reason VARCHAR(300) NOT NULL DEFAULT '',
  source VARCHAR(60) NOT NULL DEFAULT 'manual',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY dnc_entry_once (workspace_id, project_id, phone_e164, kind),
  KEY dnc_lookup (workspace_id, phone_e164)
) ENGINE=InnoDB;

-- Every scrub refusal/deferral, append-only, with its reason.
CREATE TABLE IF NOT EXISTS crm_dnc_block_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NULL,
  phone_e164 VARCHAR(20) NOT NULL DEFAULT '',
  channel VARCHAR(8) NOT NULL DEFAULT 'sms',
  verdict VARCHAR(6) NOT NULL,
  reason VARCHAR(40) NOT NULL,
  context VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY dnc_log_scope (workspace_id, project_id, id),
  KEY dnc_log_phone (workspace_id, phone_e164)
) ENGINE=InnoDB;
