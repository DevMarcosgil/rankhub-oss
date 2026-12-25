-- 849_harness_wave8c_seat_profiles.sql (Harness Wave 8c — Seat profiles, 2026-12-17)
-- Migration number: 849. The live tree's highest migration at build time was
-- 847 (Harness Wave 8a Custom Tools); 848 is reserved for the in-flight Wave
-- 8b lane, so W8c takes 849 — stated in the wave report per repo rule 11.
-- A seat is a workspace member login (users + workspace_members); this table
-- gives it a harness shape: one profile row per (workspace, user) holding the
-- seat's default project/role, its brief scaffolding-profile name + short
-- preference note, its toolkit posture (which can only NARROW what the seat's
-- keys grant — dispatch intersects, and a stored posture may never exceed
-- the seat's ceiling), its SOP/Brain collection visibility (enforced by
-- absence), its internal-only theme, and its tab landing arrangement.
-- The key -> seat binding itself needs NO migration: it rides the key's
-- existing scopes JSON as a `seat:<user_id>` entry, the Wave 4 precedent
-- (src/api/keys.js), exactly as the Wave 8 brief's §8.6 survey recommended.
-- Additive + idempotent, like every harness migration.
CREATE TABLE IF NOT EXISTS harness_seat_profiles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  default_project_id INT NULL,
  default_role_id VARCHAR(80) NULL,
  profile_name VARCHAR(24) NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  posture_json JSON NULL,
  posture_ceiling_json JSON NULL,
  brain_collections_json JSON NULL,
  sop_collections_json JSON NULL,
  theme_json JSON NULL,
  landing_json JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hsp_ws_user (workspace_id, user_id),
  KEY idx_hsp_ws (workspace_id)
) ENGINE=InnoDB;
