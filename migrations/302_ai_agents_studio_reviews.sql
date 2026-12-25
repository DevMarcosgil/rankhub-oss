-- resumable
-- GHL parity wave 2, lane 14 (2026-10-19), Agent Studio, AI Studio drafts and Reviews AI.
--   crm_ai_agents         a configured agent: instructions, an allow-list of safe tools (comma list, validated against the fixed
--                         list in src/ai/agents.js), whether it may read the knowledge base, draft or published. archived_at hides it.
--   crm_ai_agent_runs     every run of an agent: the input, the answer, the tool steps taken (JSON), tokens, status.
--   crm_ai_drafts         generated text a person reviews: AI Studio output, website and funnel page copy, review summaries, dashboard
--                         summaries. status held = the brand check refused it and body is empty.
--                         with_money = 1 when the text was written from figures that included dollar amounts (a dashboard summary made by a
--                         login with money.view); such a draft is shown only to logins with money.view.
--   crm_ai_review_settings  Reviews AI per project: tone, instructions, sign-off, and drip_per_day, the most reply drafts the
--                         background pass makes in one day. Reviews AI only ever writes a draft; nothing is posted.
--   crm_ai_review_drafts  one row per review the AI has drafted a reply for, so a review is drafted once.
CREATE TABLE IF NOT EXISTS crm_ai_agents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  instructions TEXT NOT NULL,
  tools VARCHAR(400) NOT NULL DEFAULT '',
  use_kb TINYINT NOT NULL DEFAULT 1,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  max_steps TINYINT NOT NULL DEFAULT 4,
  version INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_crm_ai_agents (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_ai_agent_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  agent_id BIGINT NOT NULL,
  contact_id BIGINT NULL,
  trigger_kind VARCHAR(12) NOT NULL DEFAULT 'manual',
  input TEXT NOT NULL,
  output TEXT NULL,
  steps MEDIUMTEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ok',
  error VARCHAR(200) NOT NULL DEFAULT '',
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_ai_agent_runs (workspace_id, project_id, agent_id, id)
);
CREATE TABLE IF NOT EXISTS crm_ai_drafts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  prompt TEXT NULL,
  body MEDIUMTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  with_money TINYINT NOT NULL DEFAULT 0,
  hold_reason VARCHAR(200) NOT NULL DEFAULT '',
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_ai_drafts (workspace_id, project_id, kind, id)
);
CREATE TABLE IF NOT EXISTS crm_ai_review_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  tone VARCHAR(40) NOT NULL DEFAULT 'warm',
  instructions TEXT NULL,
  signoff VARCHAR(120) NOT NULL DEFAULT '',
  drip_per_day TINYINT NOT NULL DEFAULT 3,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_review_settings (project_id)
);
CREATE TABLE IF NOT EXISTS crm_ai_review_drafts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  review_id BIGINT NOT NULL,
  held TINYINT NOT NULL DEFAULT 0,
  drafted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ai_review_draft (review_id),
  INDEX idx_crm_ai_review_drafts (workspace_id, project_id, drafted_at)
);
