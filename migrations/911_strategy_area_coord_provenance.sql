-- 911_strategy_area_coord_provenance.sql (Gap #9 — territory geography backfill, 2026-12-20, Claude). Additive only.
-- strategy_areas (754) stores lat/lon NOT NULL with no provenance: an area whose centre was
-- never really set carries the 0,0 sentinel, and nothing can tell an owner-typed centre from
-- an inferred one. The geography backfill (src/ros/territory-geography.js, TERRITORY_GEO_BACKFILL)
-- fills missing centres from job pins, grid centres or the shared geocoder, and stamps every
-- centre it writes — and every owner-claimed centre — with where it came from:
--   coord_source  'owner' | 'jobs-centroid' | 'grid-center' | 'geocoded-name' (NULL = unstamped legacy row)
--   coord_quality 'precise' for owner-typed, 'inferred' for jobs-centroid / grid-center,
--                 'coarse' for geocoded-name. Inferred/coarse centres are labelled, never
--                 presented as precise, on the territory board.
ALTER TABLE strategy_areas ADD COLUMN IF NOT EXISTS coord_source VARCHAR(24) NULL;
ALTER TABLE strategy_areas ADD COLUMN IF NOT EXISTS coord_quality VARCHAR(16) NULL;
