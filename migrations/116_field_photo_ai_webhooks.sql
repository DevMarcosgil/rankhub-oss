-- resumable
-- Photo AI + field webhooks (r6 photoai lane, 2026-10-05). Two tables and two columns, all scoped by workspace_id +
-- project_id.
--   field_ai_translations: every Translate run on the Photo AI page or the photo page is kept (source text, target
--     language, the translation, model and tokens), so a run is never paid twice to read it again. source_kind says
--     what was translated: a photo caption, a photo report body, or text typed on the page (source_id NULL).
--   field_webhook_deliveries: one row per delivery attempt of a field webhook (090 field_webhooks): status code, ms,
--     error, attempt. delivery_key + attempt is unique so a re-run job never logs one attempt twice.
--   field_webhooks gains a display name and who made it (the owner-only management page shows both).
CREATE TABLE IF NOT EXISTS field_ai_translations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_kind VARCHAR(16) NOT NULL DEFAULT 'text',
  source_id BIGINT NULL,
  lang CHAR(2) NOT NULL,
  source_text TEXT NOT NULL,
  body TEXT NOT NULL,
  ai_model VARCHAR(80) NULL,
  ai_input_tokens INT NULL,
  ai_output_tokens INT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_ai_translations_scope (workspace_id, project_id, created_at),
  INDEX idx_field_ai_translations_source (project_id, source_kind, source_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_webhook_deliveries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  webhook_id BIGINT NOT NULL,
  delivery_key VARCHAR(80) NOT NULL,
  event VARCHAR(48) NOT NULL,
  attempt INT NOT NULL DEFAULT 1,
  status VARCHAR(10) NOT NULL,
  status_code INT NULL,
  ms INT NULL,
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_webhook_deliveries_attempt (delivery_key, attempt),
  INDEX idx_field_webhook_deliveries_scope (workspace_id, project_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE field_webhooks ADD COLUMN name VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE field_webhooks ADD COLUMN created_by INT NULL;
