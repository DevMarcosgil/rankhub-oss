-- resumable
-- Referenced document templates can prompt with a reusable job form's questions.
ALTER TABLE field_form_fields ADD COLUMN question_hidden TINYINT(1) NOT NULL DEFAULT 0;
