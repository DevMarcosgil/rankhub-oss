-- resumable
-- Lane L (CRM_QR_CARD_PAGE, D-A4-088): a business card page, public at /card/<32 hex token>. It shows a name, a role, links, hours and a
-- save-contact (vCard) download, and can point at an existing public form of the same project. It collects nothing itself.
-- links and hours are JSON text written by src/crm/card-pages.js after validation.
CREATE TABLE IF NOT EXISTS crm_card_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  name VARCHAR(120) NOT NULL,
  title VARCHAR(120) NOT NULL DEFAULT '',
  business VARCHAR(120) NOT NULL DEFAULT '',
  phone VARCHAR(30) NOT NULL DEFAULT '',
  email VARCHAR(120) NOT NULL DEFAULT '',
  website VARCHAR(500) NOT NULL DEFAULT '',
  intro VARCHAR(500) NOT NULL DEFAULT '',
  links TEXT NULL,
  hours TEXT NULL,
  form_id BIGINT NULL,
  qr_id BIGINT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_card_token (token),
  INDEX idx_crm_card_pages (workspace_id, project_id, active)
);
