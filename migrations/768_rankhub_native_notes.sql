-- resumable
-- Personal notebooks are workspace/user scoped with project and job zero.
-- Job books use a real project and job, personal_id zero, and Field permissions.
CREATE TABLE IF NOT EXISTS rankhub_native_notes (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id INT NOT NULL,
  personal_id INT NOT NULL,
  note_id CHAR(39) NOT NULL,
  creator_id INT NOT NULL,
  request_id CHAR(36) NOT NULL,
  revision CHAR(36) NOT NULL,
  version INT UNSIGNED NOT NULL,
  archived TINYINT NOT NULL,
  pinned TINYINT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ciphertext LONGTEXT NOT NULL,
  PRIMARY KEY(workspace_id,project_id,job_id,personal_id,note_id),
  UNIQUE KEY retry_once(workspace_id,project_id,job_id,personal_id,creator_id,request_id),
  KEY by_recency(workspace_id,project_id,job_id,personal_id,archived,pinned,updated_at,note_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rankhub_note_history (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id INT NOT NULL,
  personal_id INT NOT NULL,
  note_id CHAR(39) NOT NULL,
  version INT UNSIGNED NOT NULL,
  revision CHAR(36) NOT NULL,
  ciphertext LONGTEXT NOT NULL,
  PRIMARY KEY(workspace_id,project_id,job_id,personal_id,note_id,version)
) ENGINE=InnoDB;
