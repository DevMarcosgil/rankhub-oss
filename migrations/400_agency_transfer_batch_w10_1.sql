-- resumable
-- 400_agency_transfer_batch_w10_1.sql (GHL parity W10.1, rows D-A6-057). Additive only, one ADD per statement.
-- agency_transfers.batch_token_hash: a bulk transfer offer (several sub-accounts, one token) stores the SHA-256 of its single
--   batch token on every row it creates. A single-account offer leaves it NULL and keeps its own token_hash, as before.
ALTER TABLE agency_transfers ADD COLUMN batch_token_hash CHAR(64) NULL;
ALTER TABLE agency_transfers ADD INDEX idx_agency_transfers_batch (batch_token_hash);
