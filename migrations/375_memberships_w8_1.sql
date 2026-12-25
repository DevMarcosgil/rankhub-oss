-- GoHighLevel parity W8.1 (courses: certificate on passing a quiz). Additive: two nullable columns, nothing existing is touched.
--   mem_quizzes.certificate_template_id   the certificate design issued when a learner passes this quiz (NULL = none).
--   mem_credentials.quiz_id               which quiz earned a certificate, so one quiz pass never blocks another quiz's certificate
--                                         (the one-certificate-per-course rule keys on course, section and quiz together).
ALTER TABLE mem_quizzes ADD COLUMN certificate_template_id BIGINT NULL;
ALTER TABLE mem_credentials ADD COLUMN quiz_id BIGINT NULL;
