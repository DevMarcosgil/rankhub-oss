-- resumable
CREATE TABLE IF NOT EXISTS strategy_campaigns (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vertical VARCHAR(12) NOT NULL,
  area_id INT UNSIGNED NULL,
  market VARCHAR(90) NOT NULL,
  owner_id INT NOT NULL,
  started DATE NOT NULL,
  revision INT UNSIGNED NOT NULL,
  state VARCHAR(12) NOT NULL,
  plan_json JSON NOT NULL,
  rounds_json JSON NOT NULL,
  KEY campaign_mode (workspace_id,project_id,vertical,state,id),
  KEY campaign_map (workspace_id,project_id,area_id,state)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS strategy_campaign_events (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id INT NOT NULL,
  action VARCHAR(16) NOT NULL,
  detail_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,campaign_id,revision)
) ENGINE=InnoDB;
