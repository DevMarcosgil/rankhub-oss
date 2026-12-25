-- resumable
-- Item picker favourites (2026-11-13, slice C of
-- docs/superpowers/specs/2026-11-11-rankhub-estimating-item-database-design.md).
-- Additive. favourite is NULL until someone marks the item. NULL is not a favourite.
-- The category tree is the item's existing category, split on " / ". No price column is added.
ALTER TABLE field_catalog ADD COLUMN favourite TINYINT NULL;
