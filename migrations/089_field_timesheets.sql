-- resumable
-- Time tracking (2026-10-03): the Jobber "Time tracking" idea for the Jobs lane. A worker is a named person on this
-- project's crew (optionally tied to a login through user_id) with an hourly cost rate in cents when Marcos gives one.
-- A time entry is one stretch of work on one job by one worker: a running timer has ended_at NULL and minutes NULL;
-- stopping it (or typing an entry) fills ended_at and minutes = elapsed minus break_minutes. Every start, stop, add
-- and removal lands in field_log (kind 'time'). Nothing here changes Job Costing: the Job Profit report shows
-- tracked labor as its own column next to the Job Costing labor so the two can be compared.
CREATE TABLE IF NOT EXISTS field_workers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  hourly_rate_cents INT NULL,
  user_id INT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_workers_scope (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS field_time_entries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  worker_id BIGINT NOT NULL,
  started_at DATETIME NOT NULL,
  ended_at DATETIME NULL,
  minutes INT NULL,
  break_minutes INT NOT NULL DEFAULT 0,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_time_entries_job (job_id, id),
  INDEX idx_field_time_entries_worker (worker_id, started_at)
);
