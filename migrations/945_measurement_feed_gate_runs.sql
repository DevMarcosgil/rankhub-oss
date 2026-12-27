-- G-11 + G-12 (Dec 27, 2026): measurement-provider feed orders + estimator accuracy-gate run records.
-- Additive and idempotent only.
--
--   field_measure_feed_orders  one row per measurement report ordered (or attempted) through the
--     provider feed (src/field/measurement-feed.js). An order created with no provider key configured
--     sits at status 'needs_config' and nothing is sent to any provider — the row is the record of the
--     attempt plus the owner step that unblocks it. cost_cents stays NULL until a provider quote exists:
--     the per-report cost is passed through at cost and labeled, never invented here.
--   field_estimator_gate_runs  one row per accuracy-gate run (src/field/estimator-gate.js), whatever the
--     benchmark source (uploaded GAF file, vendor measures on jobs, or a delivered feed report). Until
--     this table the gate's only record was a markdown file (CLI) or nothing at all (in-app run), so the
--     standing 0/4 could not be read back. verified_measure_ids holds the measure ids a passing,
--     non-dry run wrote accuracy='verified' on (empty for dry runs and failures).
CREATE TABLE IF NOT EXISTS field_measure_feed_orders (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'needs_config',
  external_order_id VARCHAR(120) NULL,
  cost_cents INT NULL,
  measure_id BIGINT NULL,
  owner_step VARCHAR(300) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_feed_orders_scope (workspace_id, project_id, id),
  INDEX idx_feed_orders_job (job_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_estimator_gate_runs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  run_by INT NULL,
  source VARCHAR(24) NOT NULL DEFAULT 'upload',
  dry_run TINYINT NOT NULL DEFAULT 1,
  benchmark_count INT NOT NULL DEFAULT 0,
  passed_count INT NOT NULL DEFAULT 0,
  gate_pass TINYINT NOT NULL DEFAULT 0,
  verified_measure_ids JSON NULL,
  report_md MEDIUMTEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_gate_runs_ws (workspace_id, id)
) ENGINE=InnoDB;
