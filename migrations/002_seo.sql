-- RankHub phase B schema: saved keyword lists + clusters for Keyword Strategy Builder.
-- One statement per block; the runner splits on ';' + newline.
CREATE TABLE IF NOT EXISTS keyword_lists (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  name VARCHAR(191) NOT NULL,
  seed VARCHAR(255) NOT NULL,
  location_code INT NOT NULL DEFAULT 2840,
  language_code VARCHAR(8) NOT NULL DEFAULT 'en',
  source VARCHAR(64) NOT NULL DEFAULT 'dataforseo_labs/google/keyword_suggestions/live',
  items_count INT NOT NULL DEFAULT 0,
  clusters_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_list_name (workspace_id, project_id, name),
  INDEX idx_lists_ws (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS keyword_list_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  list_id INT NOT NULL,
  keyword VARCHAR(255) NOT NULL,
  cluster VARCHAR(191) NOT NULL DEFAULT 'other',
  role VARCHAR(8) NOT NULL DEFAULT 'subpage',
  volume INT NULL,
  cpc DECIMAL(8,2) NULL,
  difficulty INT NULL,
  difficulty_method VARCHAR(16) NULL,
  intent VARCHAR(16) NULL,
  is_question TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_list_items (list_id, cluster)
);
