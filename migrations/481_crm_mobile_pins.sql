-- resumable
-- Lane K (2026-11-13): the tiles a person pins to their phone home (/crm/mobile, flag CRM_MOBILE_HOME). One row per person and
-- tile; position orders them. Additive only.
CREATE TABLE IF NOT EXISTS crm_mobile_pins (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  tile_key VARCHAR(30) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, user_id, tile_key)
);
