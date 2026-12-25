-- WhatsApp over Meta's Cloud API (GHL parity GHL-030/031/546, 2026-10-31; src/crm/whatsapp.js).
-- crm_whatsapp_settings keeps the non-secret half of the connection (the token and app secret are sealed in
-- project_connections kind 'whatsapp'); hook_token is the public webhook path /hooks/whatsapp/<token>.
-- crm_whatsapp_templates learns Meta's template id; crm_messages learns which approved template a draft sends
-- (name:language) when the contact's 24-hour window is closed.
ALTER TABLE crm_whatsapp_settings
  ADD COLUMN phone_number_id VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN waba_id VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN verified_name VARCHAR(120) NOT NULL DEFAULT '',
  ADD COLUMN hook_token CHAR(32) NULL,
  ADD COLUMN last_sync_at DATETIME(3) NULL,
  ADD COLUMN last_received_at DATETIME(3) NULL,
  ADD UNIQUE KEY uq_crm_whatsapp_hook (hook_token);
ALTER TABLE crm_whatsapp_templates
  ADD COLUMN remote_id VARCHAR(40) NOT NULL DEFAULT '',
  ADD COLUMN synced_at DATETIME(3) NULL;
ALTER TABLE crm_messages ADD COLUMN wa_template VARCHAR(100) NULL;
