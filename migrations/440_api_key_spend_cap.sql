-- resumable
-- Per-key monthly spend cap (2026-11-13, Marcos: let an agent with a run key fetch paid data itself, within a limit).
-- api_keys.max_spend_usd_month: NULL = no key limit (the workspace plan cap still applies). spend_reservations.api_key_id
-- records which key started each paid call, so the key's month total is the sum of its own reservations. Additive.
ALTER TABLE api_keys ADD COLUMN max_spend_usd_month DECIMAL(10,4) NULL;
ALTER TABLE spend_reservations ADD COLUMN api_key_id INT NULL;
CREATE INDEX idx_spend_reservations_key_month ON spend_reservations (api_key_id, created_at);
