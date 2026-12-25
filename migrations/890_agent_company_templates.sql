-- Migration 890: W7 Stage 2 — Company Templates (flag AGENT_TEMPLATES, src/agents/templates.js). Additive only.
-- Migration number: 890. Basis (repo rule 11, stated at build time, Dec 18 2026):
-- origin/main's ledger tops at 851 (Harness goals); the in-flight Codex
-- integration branch (codex/integrate-903-905-2026-12-17, not yet on main)
-- occupies 852–885; a concurrent lane holds a slot past 885. 890 is the next
-- number clear of every known claim; a renumber at integration time is a
-- rename of this file only (the table name carries no number).
-- A saved company template is a STRUCTURE document — agent packages (roles),
-- SOP texts and flow definitions, with every cross-reference by slug — saved
-- by one workspace (an export of its own setup, or an imported copy). It never
-- holds the source business's records, customer/job data, credentials or keys:
-- the payload is built from an explicit field allowlist and must pass the
-- secret/record scanner in src/agents/templates.js before it is stored here.
-- Built-in templates (CRR "Home Services Company v1", the Beattyville facility
-- pack) live in code (src/agents/builtin-templates.js), not in this table.
-- Ship dark: nothing reads or writes this table while AGENT_TEMPLATES is off.
-- MariaDB contract per migration 725: bare ENGINE=InnoDB, no CHARSET/COLLATE,
-- workspace_id INT NOT NULL, BIGINT satellite keys, INT user keys.
CREATE TABLE IF NOT EXISTS va_company_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  slug VARCHAR(140) NOT NULL,
  name VARCHAR(180) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  payload_json LONGTEXT NOT NULL,
  checksum_sha256 CHAR(64) NOT NULL,
  source_workspace_id INT NULL,
  created_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vct_ws_slug (workspace_id, slug),
  KEY idx_vct_ws (workspace_id)
) ENGINE=InnoDB;
