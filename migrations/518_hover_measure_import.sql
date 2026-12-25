-- HOVER summarized JSON import (2026-11-28). field_measures.source gains 'import_hover'.
-- The published HOVER summarized_json carries totals and no roof drawing. Ridges and hips stay one number.
-- Replay-safe: MODIFY COLUMN to a superset of the migration 335 enum. MariaDB cannot add an ENUM value any other way.
-- Keep the existing values and ordinals. Refuse a table-copy algorithm or a blocking table lock.
ALTER TABLE field_measures MODIFY COLUMN source ENUM('draw','draw+lidar','manual','import_gaf','import_eagleview','auto','plan','import_hover') NOT NULL DEFAULT 'draw', ALGORITHM=INPLACE, LOCK=NONE;
