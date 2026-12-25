-- 041 (2026-10-02): city-level search volume.
-- local_volume caches Google Ads Keyword Planner volume (DataForSEO keywords_data/google_ads/search_volume/live)
-- per keyword + location_code + month (the UTC month it was fetched). A row is fresh for 30 days after fetched_at,
-- page loads read only fresh rows and never call the API. search_volume NULL with no_data = 1 means Google Ads
-- returned nothing for that keyword in that place (stored so the same keyword is not paid for twice).
CREATE TABLE IF NOT EXISTS local_volume (
  keyword VARCHAR(100) NOT NULL,
  location_code INT NOT NULL,
  month CHAR(7) NOT NULL,
  search_volume INT NULL,
  competition VARCHAR(10) NULL,
  competition_index INT NULL,
  cpc DECIMAL(10,2) NULL,
  low_bid DECIMAL(10,2) NULL,
  high_bid DECIMAL(10,2) NULL,
  monthly_searches JSON NULL,
  spell VARCHAR(100) NULL,
  no_data TINYINT(1) NOT NULL DEFAULT 0,
  cost_usd DECIMAL(10,5) NOT NULL DEFAULT 0,
  fetched_at DATETIME NOT NULL,
  PRIMARY KEY (keyword, location_code, month),
  INDEX idx_local_volume_loc (location_code, fetched_at)
);

-- Local markets per project: the cities the volume switch offers. Codes must come from src/data/locations.js
-- (verified against keywords_data/google_ads/locations/us on 2026-10-02). A project with no rows falls back to
-- the default pair (Richmond KY 1017874, Lexington KY 1017818) in code.
CREATE TABLE IF NOT EXISTS project_markets (
  project_id INT NOT NULL,
  location_code INT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, location_code)
);

INSERT IGNORE INTO project_markets (project_id, location_code, position) SELECT id, 1017874, 0 FROM projects;
INSERT IGNORE INTO project_markets (project_id, location_code, position) SELECT id, 1017818, 1 FROM projects;
