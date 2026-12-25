-- GHL parity wave 2, lane 10 (2026-10-19): native memberships, part 2 - quizzes, assignments, certificates and badges, member notices.
--   mem_quizzes        a graded quiz on a lesson. questions is a JSON array of { key, type: choice | multi | truefalse, label, options[], correct[], points };
--                      pass_pct is the pass mark, max_attempts NULL = unlimited retakes. Grading is right or wrong (src/memberships/quiz-grade.js); the lead
--                      quizzes of migration 275 score points per answer instead, so they share the idea and nothing else.
--   mem_quiz_attempts  one row per try: answers, score_pct, passed.
--   mem_submissions    an assignment answer and the staff verdict (submitted | passed | failed) with feedback.
--   mem_cert_templates the certificate designer: heading, body text with {{member}} {{course}} {{date}} merge words, signer, accent colour.
--   mem_credentials    issued certificates and badges. code is the public verification code (/share/verify/<code>); revoked_at turns one off.
--   mem_notifications  notices shown inside the member portal (a staff message, a quiz result, a certificate). Nothing is pushed or emailed from here.
-- resumable
CREATE TABLE IF NOT EXISTS mem_quizzes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  lesson_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  questions JSON NULL,
  pass_pct INT NOT NULL DEFAULT 70,
  max_attempts INT NULL,
  email_learner TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_quizzes_lesson (lesson_id),
  INDEX idx_mem_quizzes (workspace_id, project_id, course_id)
);
CREATE TABLE IF NOT EXISTS mem_quiz_attempts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  quiz_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  answers JSON NULL,
  score_pct INT NOT NULL DEFAULT 0,
  passed TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_quiz_attempts (workspace_id, project_id, quiz_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_submissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  lesson_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  body TEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'submitted',
  feedback TEXT NULL,
  graded_by INT NULL,
  graded_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_submissions (workspace_id, project_id, lesson_id, member_id, status)
);
CREATE TABLE IF NOT EXISTS mem_cert_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  heading VARCHAR(120) NOT NULL DEFAULT 'Certificate of Completion',
  body_text VARCHAR(600) NOT NULL DEFAULT 'This certifies that {{member}} completed {{course}} on {{date}}.',
  signer_name VARCHAR(120) NULL,
  signer_title VARCHAR(120) NULL,
  accent VARCHAR(7) NOT NULL DEFAULT '#1f3a5f',
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_cert_templates (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS mem_credentials (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'certificate',
  course_id BIGINT NULL,
  category_id BIGINT NULL,
  template_id BIGINT NULL,
  title VARCHAR(200) NOT NULL,
  code VARCHAR(20) NOT NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'auto',
  issued_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY uq_mem_credentials_code (code),
  INDEX idx_mem_credentials (workspace_id, project_id, member_id, kind)
);
CREATE TABLE IF NOT EXISTS mem_notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  member_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  body VARCHAR(600) NULL,
  href VARCHAR(200) NULL,
  read_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_notifications (workspace_id, project_id, member_id, read_at)
);
