-- 636_projects_brand_key.sql (ROS D4, 2026-12-07). Additive only.
-- projects.brand_key: the single authoritative home for the project-to-brand
-- mapping (ROS D3 section 4). NULL = unrecorded, renders the neutral shell
-- default. Written only from Workspace Settings; never accepted from a caller
-- on a render path. Approved keys: crr, cps, cpr, realty, cbr, default.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS brand_key VARCHAR(64) NULL;
