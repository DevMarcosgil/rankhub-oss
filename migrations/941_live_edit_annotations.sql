-- 941: Live Edit + Annotate (Dec 25, 2026; owner order "Approve and deploy this").
-- Three additive tables behind the LIVE_EDIT flag:
-- 1. live_edit_overrides — the owner's visual CSS overrides on app-rendered
--    pages. One row per (workspace, scope, page, selector); the CSS is a
--    sanitized declaration block (src/live-edit/css.js is the security
--    boundary — nothing script-shaped can be stored), served to every
--    visitor inside a <style data-rh-live-edit> element at page render.
--    Scopes: page (one URL path), site (every page), selector ("this
--    element everywhere" — served site-wide, recorded as its own scope so
--    the panel can tell the owner's intent apart).
-- 2. live_edit_override_versions — every save is a version; rollback
--    appends a NEW version carrying the restored CSS, so history is never
--    rewritten (the working-memory snapshot rule, applied to CSS).
-- 3. live_edit_annotations — the Annotate mode's work items: a mark pinned
--    to the element it concerns (selector path + normalized mark geometry),
--    the owner's words, and a best-effort screenshot. State machine:
--    draft → sent → in_progress → done. Agents read and resolve them
--    through the harness/live-edit tool; CSS itself is never writable
--    through any API key — owner session only.
CREATE TABLE IF NOT EXISTS live_edit_overrides (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  scope VARCHAR(16) NOT NULL DEFAULT 'page',
  page_path VARCHAR(500) NOT NULL DEFAULT '',
  selector VARCHAR(500) NOT NULL,
  css_text TEXT NOT NULL,
  current_version INT NOT NULL DEFAULT 1,
  active TINYINT NOT NULL DEFAULT 1,
  created_by_user_id INT NULL,
  updated_by_user_id INT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_le_override (workspace_id, scope, page_path(191), selector(191)),
  INDEX idx_le_override_page (workspace_id, active, scope)
);
CREATE TABLE IF NOT EXISTS live_edit_override_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  override_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  version INT NOT NULL,
  css_text TEXT NOT NULL,
  note VARCHAR(200) NULL,
  created_by_user_id INT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_le_version (override_id, version),
  INDEX idx_le_versions_override (override_id, version)
);
CREATE TABLE IF NOT EXISTS live_edit_annotations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  page_path VARCHAR(500) NOT NULL DEFAULT '',
  selector VARCHAR(500) NULL,
  note TEXT NOT NULL,
  marks_json JSON NULL,
  screenshot MEDIUMTEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft',
  resolution_note TEXT NULL,
  created_by_user_id INT NULL,
  resolved_by_user_id INT NULL,
  resolved_by_api_key_id BIGINT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_le_annotations_ws (workspace_id, status, created_at),
  INDEX idx_le_annotations_project (workspace_id, project_id, status)
);
