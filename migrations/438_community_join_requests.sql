-- resumable
-- GHL parity W8.2 D-A4-103 (communities): a group that asks to be approved. Staff set the questions a joiner answers and approve or
-- reject each request; a rejection is an in-portal notice only. Additive: a new nullable column and a new table. Off unless
-- CRM_COMMUNITY_JOIN_REQUESTS=1 (the code ignores both when the flag is off).
ALTER TABLE mem_groups ADD COLUMN join_questions TEXT NULL;
CREATE TABLE IF NOT EXISTS mem_join_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  answers TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  decided_by INT NULL,
  decided_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_join_request (workspace_id, project_id, group_id, member_id),
  INDEX idx_mem_join_requests (workspace_id, project_id, group_id, status)
);
