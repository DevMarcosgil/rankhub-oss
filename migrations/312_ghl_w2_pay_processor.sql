-- GHL parity wave 2, lane 17 (2026-10-19), Payments: the payment processor layer. Nothing here charges anyone until a person
-- saves keys AND switches online payments on for the project AND the server flag CRM_STRIPE_ENABLED is set.
--   crm_pay_accounts      one row per project and provider: the sealed keys (never readable back), a hook token that names the
--                         webhook address, test or live mode, the accepted payment methods, and the project's on/off switch.
--   crm_pay_channels      which provider takes which kind of sale (invoice, payment link, order form, booking, subscription,
--                         text to pay) and whether that channel is on.
--   crm_pay_customers     the processor's customer id for a contact. Only an id, never a card.
--   crm_pay_methods       a saved payment method: brand, last four digits and expiry, nothing that can be charged without the processor.
--   crm_pay_transactions  every online charge attempt. amount_cents and refunded_cents are integer cents. idem_key is the idempotency
--                         key sent to the processor and is unique per project, so a repeated click or retry is one charge.
--   crm_pay_refunds       every refund, one row per refund request (request_key is unique per project).
--   crm_pay_events        every webhook event received, unique on (project, provider, event id) so a redelivery does nothing.
-- resumable
CREATE TABLE IF NOT EXISTS crm_pay_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  hook_token CHAR(32) NOT NULL,
  sealed_keys TEXT NULL,
  key_hint VARCHAR(12) NOT NULL DEFAULT '',
  mode VARCHAR(8) NOT NULL DEFAULT 'test',
  online_enabled TINYINT NOT NULL DEFAULT 0,
  methods VARCHAR(200) NOT NULL DEFAULT 'card',
  save_cards TINYINT NOT NULL DEFAULT 0,
  statement_descriptor VARCHAR(22) NOT NULL DEFAULT '',
  updated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_account (project_id, provider),
  UNIQUE KEY uq_crm_pay_hook (hook_token),
  INDEX idx_crm_pay_account_ws (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_pay_channels (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel VARCHAR(20) NOT NULL,
  provider VARCHAR(16) NOT NULL DEFAULT 'stripe',
  enabled TINYINT NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_channel (project_id, channel),
  INDEX idx_crm_pay_channel_ws (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_pay_customers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  customer_ref VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_customer (project_id, contact_id, provider),
  INDEX idx_crm_pay_customer_ref (workspace_id, provider, customer_ref)
);
CREATE TABLE IF NOT EXISTS crm_pay_methods (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  method_ref VARCHAR(80) NOT NULL,
  brand VARCHAR(20) NOT NULL DEFAULT '',
  last4 CHAR(4) NOT NULL DEFAULT '',
  exp_month TINYINT NULL,
  exp_year SMALLINT NULL,
  is_default TINYINT NOT NULL DEFAULT 0,
  removed_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_method (project_id, provider, method_ref),
  INDEX idx_crm_pay_method_contact (workspace_id, project_id, contact_id, removed_at)
);
CREATE TABLE IF NOT EXISTS crm_pay_transactions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NULL,
  document_id BIGINT NULL,
  order_id BIGINT NULL,
  link_id BIGINT NULL,
  subscription_id BIGINT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'invoice',
  provider VARCHAR(16) NOT NULL,
  provider_ref VARCHAR(80) NULL,
  checkout_ref VARCHAR(80) NULL,
  idem_key VARCHAR(80) NOT NULL,
  amount_cents BIGINT NOT NULL,
  refunded_cents BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  failure VARCHAR(300) NOT NULL DEFAULT '',
  manual_payment_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  succeeded_at DATETIME NULL,
  UNIQUE KEY uq_crm_pay_tx_idem (project_id, idem_key),
  INDEX idx_crm_pay_tx_ref (workspace_id, provider, provider_ref),
  INDEX idx_crm_pay_tx_checkout (workspace_id, provider, checkout_ref),
  INDEX idx_crm_pay_tx_list (workspace_id, project_id, id),
  INDEX idx_crm_pay_tx_doc (workspace_id, document_id),
  INDEX idx_crm_pay_tx_order (workspace_id, order_id),
  INDEX idx_crm_pay_tx_sub (workspace_id, subscription_id)
);
CREATE TABLE IF NOT EXISTS crm_pay_refunds (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  transaction_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  reason VARCHAR(80) NOT NULL DEFAULT '',
  provider_ref VARCHAR(80) NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  request_key CHAR(36) NOT NULL,
  books_applied TINYINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_refund_key (project_id, request_key),
  INDEX idx_crm_pay_refund_tx (workspace_id, transaction_id)
);
CREATE TABLE IF NOT EXISTS crm_pay_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  event_id VARCHAR(80) NOT NULL,
  event_type VARCHAR(60) NOT NULL DEFAULT '',
  body MEDIUMTEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'received',
  error VARCHAR(300) NOT NULL DEFAULT '',
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  processed_at DATETIME NULL,
  UNIQUE KEY uq_crm_pay_event (project_id, provider, event_id),
  INDEX idx_crm_pay_event_ws (workspace_id, project_id, id)
);
