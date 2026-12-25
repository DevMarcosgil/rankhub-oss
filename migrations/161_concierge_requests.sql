-- 161_concierge_requests.sql (Concierge Plan A, 2026-10-07): requests on a move, their repairs, and the AI runs table.
-- resumable
-- Spec: docs/superpowers/specs/2026-10-07-concierge-app-design.md (Data model "161_concierge_requests.sql").
-- concierge_requests       one ask on a move, owned by the provider project (workspace_id, project_id). kind single |
--                          multi | inspection | warranty (warranty is written by Plan B only). urgency normal |
--                          emergency. status new | reviewed | accepted | in_progress | done | cancelled. submitted_by
--                          client | referrer | provider. document_id = the inspection report (field_documents).
--                          proposal_id = the one proposal its catalog repairs price into: not in the spec's column
--                          list, added so "one proposal per request" has a row to point at. invoice_document_id = the
--                          draft invoice made when the request is done (crm_documents).
-- concierge_request_items  one repair. trade = a data/trades.json key or ''. source typed | ai | inspection. route crew |
--                          vendor | declined, NULL until routed. status proposed | accepted | declined | scheduled |
--                          done. qty is DECIMAL(10,2), a quantity and never money. work_order_id = its field_work_orders row.
-- concierge_ai_runs        an inspection-report AI proposal waiting for Confirm (Plan C writes it), cost in micro-dollars.
-- Every statement is CREATE TABLE IF NOT EXISTS. No CHARACTER SET or COLLATE here. No UNIQUE key besides the primary keys.
CREATE TABLE IF NOT EXISTS concierge_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  move_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NULL,
  urgency VARCHAR(10) NOT NULL DEFAULT 'normal',
  document_id BIGINT NULL,
  parent_request_id BIGINT NULL,
  proposal_id BIGINT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'new',
  submitted_by VARCHAR(10) NOT NULL,
  accepted_at DATETIME(3) NULL,
  done_at DATETIME(3) NULL,
  invoice_document_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_concierge_requests_move (move_id, status),
  KEY idx_concierge_requests_scope (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS concierge_request_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  request_id BIGINT NOT NULL,
  seq INT NOT NULL,
  text VARCHAR(500) NOT NULL,
  trade VARCHAR(40) NOT NULL DEFAULT '',
  source VARCHAR(10) NOT NULL DEFAULT 'typed',
  page_ref VARCHAR(40) NOT NULL DEFAULT '',
  catalog_id BIGINT NULL,
  qty DECIMAL(10,2) NULL,
  route VARCHAR(8) NULL,
  vendor_id BIGINT NULL,
  work_order_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'proposed',
  warranty_until DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_concierge_items_request (request_id, seq),
  KEY idx_concierge_items_wo (work_order_id)
);
CREATE TABLE IF NOT EXISTS concierge_ai_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  request_id BIGINT NOT NULL,
  model VARCHAR(64) NOT NULL,
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_microusd BIGINT NOT NULL DEFAULT 0,
  proposed_json JSON NULL,
  confirmed TINYINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_concierge_ai_runs_request (request_id)
);
