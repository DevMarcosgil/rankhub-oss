-- resumable
-- Stairways on an estimate floor plan (S6). The type is a column so a stair area is not only a JSON blob.
-- Typed properties and the two stair quantities stay in geometry and quantities JSON. Empty quantities stay null.
-- One ADD COLUMN. Replay-safe. No column or table is dropped or renamed.
ALTER TABLE field_estimate_areas ADD COLUMN stair_type VARCHAR(40) NULL;
