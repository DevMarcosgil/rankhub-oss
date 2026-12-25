-- resumable
-- GHL parity wave 2, lane 14 (2026-10-19), AI Employee core: workspace AI settings and plan, usage metering, knowledge base.
--   crm_ai_settings      one row per workspace. enabled is the master switch (off by default). plan: pay_per_use (metered, no
--                        RankHub cap), capped (monthly_cap_cents the owner chose), unlimited (no RankHub cap). rebill_markup_bp is the
--                        markup in basis points a statement adds on top of cost (nothing is charged here). workflow_ai_enabled turns the
--                        Workflow AI steps on. provider names the model vendor: anthropic, openai, gemini or mistral.
--   crm_ai_usage         one row per model call: feature, provider, model, tokens, cost in millionths of a dollar (cost_micro). A failed
--                        call is recorded with status error and zero cost. This is what plans, caps and rebilling statements read.
--   crm_ai_kb_sources    a knowledge item a bot or agent may quote: a document (pasted text), a web page, or a question and answer.
--   crm_ai_kb_chunks     the source split into passages of about 900 characters. Retrieval ranks these in the app; no external vector store.
--   crm_ai_kb_gaps       questions the bot or Ask AI could not answer from the knowledge base, counted, for the gaps report.
CREATE TABLE IF NOT EXISTS crm_ai_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  enabled TINYINT NOT NULL DEFAULT 0,
  plan VARCHAR(12) NOT NULL DEFAULT 'pay_per_use',
  monthly_cap_cents INT NULL,
  rebill_markup_bp INT NOT NULL DEFAULT 0,
  workflow_ai_enabled TINYINT NOT NULL DEFAULT 0,
  provider VARCHAR(12) NOT NULL DEFAULT 'anthropic',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS crm_ai_usage (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  feature VARCHAR(24) NOT NULL,
  provider VARCHAR(12) NOT NULL DEFAULT 'anthropic',
  model VARCHAR(60) NOT NULL DEFAULT '',
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_micro BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'ok',
  ref VARCHAR(60) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_ai_usage (workspace_id, created_at),
  INDEX idx_crm_ai_usage_feature (workspace_id, project_id, feature, created_at)
);
CREATE TABLE IF NOT EXISTS crm_ai_kb_sources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  title VARCHAR(160) NOT NULL,
  url VARCHAR(1000) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'ready',
  enabled TINYINT NOT NULL DEFAULT 1,
  chunk_count INT NOT NULL DEFAULT 0,
  char_count INT NOT NULL DEFAULT 0,
  content_hash CHAR(64) NOT NULL DEFAULT '',
  error VARCHAR(200) NOT NULL DEFAULT '',
  fetched_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_kb_hash (project_id, content_hash),
  INDEX idx_crm_ai_kb_sources (workspace_id, project_id, enabled)
);
CREATE TABLE IF NOT EXISTS crm_ai_kb_chunks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_id BIGINT NOT NULL,
  seq INT NOT NULL,
  body TEXT NOT NULL,
  INDEX idx_crm_ai_kb_chunks (workspace_id, project_id, source_id, seq)
);
CREATE TABLE IF NOT EXISTS crm_ai_kb_gaps (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  question_key CHAR(40) NOT NULL,
  question VARCHAR(300) NOT NULL,
  asks INT NOT NULL DEFAULT 1,
  origin VARCHAR(12) NOT NULL DEFAULT 'bot',
  resolved TINYINT NOT NULL DEFAULT 0,
  last_asked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_kb_gap (project_id, question_key),
  INDEX idx_crm_ai_kb_gaps (workspace_id, project_id, resolved, asks)
);
