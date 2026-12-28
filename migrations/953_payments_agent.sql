-- G-25 Payments Agent (2026-12-27): the owner approval queue the agent proposes into.
-- One row per proposal: a draft invoice for installed-but-unbilled work, a chase (dunning)
-- draft for an overdue receivable, or a supplier-bill <-> purchase-order match suggestion.
-- The agent NEVER sends an invoice, NEVER sends a chase message and NEVER moves money:
-- a proposal is inert until the owner approves or dismisses it here, and approval only
-- materializes DRAFT-side records (a draft invoice document, a draft dunning row) through
-- the existing Books flows. Additive and idempotent; MariaDB 10.11 compatible.
CREATE TABLE IF NOT EXISTS books_payments_agent_proposals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL, -- invoice_draft | chase_draft | bill_po_match
  status VARCHAR(12) NOT NULL DEFAULT 'proposed', -- proposed | approved | dismissed
  party VARCHAR(160) NOT NULL DEFAULT '',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  dedupe_key VARCHAR(120) NOT NULL,
  payload_json TEXT NULL,
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  result_json TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_pay_agent_dedupe (workspace_id, project_id, dedupe_key),
  INDEX idx_books_pay_agent_queue (workspace_id, project_id, status, kind)
);
