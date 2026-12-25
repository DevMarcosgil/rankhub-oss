-- GHL lane 7 (2026-10-19): quizzes. form_type 'quiz' (crm_forms.form_type is VARCHAR(8)) scores answers and maps the
-- total to a result range: result_buckets is a JSON array of { title, min, max, message }; the submission keeps the range title.
ALTER TABLE crm_forms ADD COLUMN result_buckets JSON NULL;
ALTER TABLE crm_submissions ADD COLUMN result_title VARCHAR(160) NULL;
