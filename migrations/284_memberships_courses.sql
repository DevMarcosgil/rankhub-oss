-- GHL parity wave 2, lane 10 (2026-10-19): native memberships, part 1 - members, the member login link, courses.
--   mem_members        one learner or community member per project. contact_id points at the CRM contact (NULL for a member added by
--                      hand); the contact is how workflow triggers and actions find the member.
--   mem_member_links   the member login. A random token is shown once; only its SHA-256 is stored (src/util/token-hash.js), like every
--                      other public link. Links expire, can be turned off one by one or all at once, and stop working when the member is blocked.
--   mem_courses        a course: categories (sections, one level of sub-sections) hold lessons. status draft | published | archived.
--   mem_categories     a section of a course. drip_days / drip_on release it later than the course (see mem_lessons).
--   mem_lessons        text, video link, embedded page, file link or assignment. drip_days counts from the member's access to the course,
--                      drip_on is a calendar day; the later of the lesson's and its category's rule wins; both NULL = open at once.
--   mem_offers         what a member is given: one or more courses (mem_offer_courses) and, from migration 286, community groups. price_id is
--                      the catalog price (crm_prices) it is sold at; nothing here charges a card.
--   mem_access         a member's grant of an offer (active or revoked); one row per member and offer, kept for history.
--   mem_progress       one row per member and lesson: started_at, completed_at.
--   mem_category_progress / mem_course_progress   started and completed stamps for a section and a whole course (they raise the workflow triggers).
-- resumable
CREATE TABLE IF NOT EXISTS mem_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NULL,
  display_name VARCHAR(120) NOT NULL DEFAULT '',
  email VARCHAR(254) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  last_login_at DATETIME(3) NULL,
  login_count INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_members_contact (project_id, contact_id),
  INDEX idx_mem_members (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS mem_member_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint VARCHAR(8) NOT NULL DEFAULT '',
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) NULL,
  last_used_at DATETIME(3) NULL,
  uses INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_member_links_token (token_hash),
  INDEX idx_mem_member_links (workspace_id, project_id, member_id, revoked_at)
);
CREATE TABLE IF NOT EXISTS mem_courses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NULL,
  cover_url VARCHAR(500) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  welcome_badge TINYINT NOT NULL DEFAULT 0,
  certificate_template_id BIGINT NULL,
  upsell_offer_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_mem_courses (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS mem_categories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  parent_id BIGINT NULL,
  title VARCHAR(160) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  drip_days INT NULL,
  drip_on DATE NULL,
  certificate_template_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_categories (workspace_id, project_id, course_id, position)
);
CREATE TABLE IF NOT EXISTS mem_lessons (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  category_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'text',
  body MEDIUMTEXT NULL,
  media_url VARCHAR(500) NULL,
  position INT NOT NULL DEFAULT 0,
  drip_days INT NULL,
  drip_on DATE NULL,
  published TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_lessons (workspace_id, project_id, course_id, category_id, position)
);
CREATE TABLE IF NOT EXISTS mem_offers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NULL,
  price_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_offers (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS mem_offer_courses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  offer_id BIGINT NOT NULL,
  course_id BIGINT NOT NULL,
  UNIQUE KEY uq_mem_offer_courses (offer_id, course_id),
  INDEX idx_mem_offer_courses (workspace_id, project_id, course_id)
);
CREATE TABLE IF NOT EXISTS mem_access (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  offer_id BIGINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  source VARCHAR(12) NOT NULL DEFAULT 'staff',
  granted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY uq_mem_access (member_id, offer_id),
  INDEX idx_mem_access (workspace_id, project_id, offer_id, status)
);
CREATE TABLE IF NOT EXISTS mem_progress (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  course_id BIGINT NOT NULL,
  lesson_id BIGINT NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  UNIQUE KEY uq_mem_progress (member_id, lesson_id),
  INDEX idx_mem_progress (workspace_id, project_id, course_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_category_progress (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  course_id BIGINT NOT NULL,
  category_id BIGINT NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  UNIQUE KEY uq_mem_category_progress (member_id, category_id),
  INDEX idx_mem_category_progress (workspace_id, project_id, course_id)
);
CREATE TABLE IF NOT EXISTS mem_course_progress (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  course_id BIGINT NOT NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at DATETIME(3) NULL,
  UNIQUE KEY uq_mem_course_progress (member_id, course_id),
  INDEX idx_mem_course_progress (workspace_id, project_id, course_id)
);
