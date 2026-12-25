-- 111_simple_profiles.sql — the three setup answers of Simple mode. Spec 2026-10-04-simple-mode §3.3.
CREATE TABLE IF NOT EXISTS simple_profiles (
  project_id INT NOT NULL PRIMARY KEY,
  services JSON NOT NULL,
  towns JSON NOT NULL,
  rivals JSON NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
