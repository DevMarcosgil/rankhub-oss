-- resumable
-- Only one owner likeness per workspace. A mascot never creates a profile.
CREATE TABLE IF NOT EXISTS twin_profiles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  owner_id BIGINT UNSIGNED NOT NULL,
  consent_version VARCHAR(24) NOT NULL,
  consented_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY twin_single_owner (workspace_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS twin_films (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  owner_id BIGINT UNSIGNED NOT NULL,
  profile_id BIGINT UNSIGNED NULL,
  presenter VARCHAR(12) NOT NULL,
  title VARCHAR(100) NOT NULL,
  script TEXT NOT NULL,
  short_script VARCHAR(320) NOT NULL,
  caption TEXT NOT NULL,
  hashtags VARCHAR(240) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  provider_ciphertext TEXT NULL,
  reservation_id CHAR(36) NULL,
  approved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY twin_library (workspace_id,project_id,owner_id,id)
) ENGINE=InnoDB;

-- Encrypted chunks keep every query below the usual max_allowed_packet.
-- Recording samples have film_id = 0. Mascot films have profile_id = 0.
CREATE TABLE IF NOT EXISTS twin_media (
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  owner_id BIGINT UNSIGNED NOT NULL,
  profile_id BIGINT UNSIGNED NOT NULL,
  film_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(12) NOT NULL,
  chunk_no SMALLINT UNSIGNED NOT NULL,
  mime VARCHAR(32) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  ciphertext MEDIUMTEXT NOT NULL,
  PRIMARY KEY (workspace_id,project_id,owner_id,film_id,kind,chunk_no)
) ENGINE=InnoDB;
