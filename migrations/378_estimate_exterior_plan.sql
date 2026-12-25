-- resumable
-- Exterior plan on an estimate (2026-11-10). A third sketch kind beside floor and roof. data stays the same JSON
-- document; each closed wall becomes an exterior area. Replay-safe: MODIFY COLUMN to an enum that already holds
-- floor and roof. No new column, no CHARACTER SET / COLLATE.
ALTER TABLE field_estimate_sketches MODIFY COLUMN kind ENUM('floor','roof','exterior') NOT NULL;
