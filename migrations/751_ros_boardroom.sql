-- resumable
-- Owner-entered records for one business. Resolutions and their reasons are append-only.
CREATE TABLE IF NOT EXISTS ros_board_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_by INT NOT NULL,
  request_key VARCHAR(64) NOT NULL,
  submission_hash CHAR(64) NOT NULL,
  kind VARCHAR(20) NOT NULL,
  topic VARCHAR(40) NULL,
  title VARCHAR(160) NOT NULL,
  lead_name VARCHAR(100) NOT NULL,
  due_on DATE NOT NULL,
  repeat_cycle VARCHAR(12) NOT NULL DEFAULT 'once',
  anchor_day TINYINT NOT NULL,
  state VARCHAR(20) NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY board_requests (workspace_id,project_id,created_by,request_key),
  UNIQUE KEY board_topic (workspace_id,project_id,topic),
  KEY board_due (workspace_id,project_id,kind,state,due_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_board_history (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id BIGINT NOT NULL,
  revision INT NOT NULL,
  actor_id INT NOT NULL,
  due_on DATE NOT NULL,
  lead_name VARCHAR(100) NOT NULL,
  state VARCHAR(20) NOT NULL,
  note TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,item_id,revision)
) ENGINE=InnoDB;
