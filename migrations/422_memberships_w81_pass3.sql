-- GHL parity W8.1 pass 3 (courses). Additive only: two nullable columns and one new table. Nothing existing is touched.
--   mem_lessons.certificate_template_id   the certificate design an assignment lesson issues when the teacher marks an answer passed (NULL = none). GHL-209.
--   mem_credentials.lesson_id              which assignment earned a certificate, so one assignment never blocks another (the one-certificate rule keys on course, section, quiz and now lesson).
--   mem_course_tags                        free tags on a course (language, difficulty, topic) that learners filter their courses by. D-A4-106.
ALTER TABLE mem_lessons ADD COLUMN certificate_template_id BIGINT NULL;
ALTER TABLE mem_credentials ADD COLUMN lesson_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS mem_course_tags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  course_id BIGINT NOT NULL,
  tag VARCHAR(40) NOT NULL,
  UNIQUE KEY uq_mem_course_tags (course_id, tag),
  INDEX idx_mem_course_tags (workspace_id, project_id, tag)
);
