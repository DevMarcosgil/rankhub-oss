-- resumable
-- Roofr lane L2 (2026-11-01). Additive and replay-safe; no existing row is rewritten.
--   field_proposals.customer_note      what the customer typed in the notes box when they signed; NULL = none
--   workspace_profile.proposal_profit_type   the workspace default for a new proposal option: margin (share of the price) or markup (on cost)
--   workspace_profile.proposal_default_rate_bp   its default rate in basis points; NULL = none, the template's rate stands
--   workspace_profile.proposal_min_rate_bp       its minimum, in the same profit type; NULL = none
ALTER TABLE field_proposals ADD COLUMN customer_note VARCHAR(2000) NULL;
ALTER TABLE workspace_profile ADD COLUMN proposal_profit_type VARCHAR(8) NOT NULL DEFAULT 'margin';
ALTER TABLE workspace_profile ADD COLUMN proposal_default_rate_bp INT NULL;
ALTER TABLE workspace_profile ADD COLUMN proposal_min_rate_bp INT NULL;
