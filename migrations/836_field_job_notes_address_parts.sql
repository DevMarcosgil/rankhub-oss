-- resumable
-- Notes retention (2026-12-15): field_jobs gains the four fields the API used to
-- drop silently on job create/update — a free-text job note and the address parts
-- (city / state / zip) callers send alongside the street address. Additive only;
-- existing rows keep NULL notes and blank parts, and nothing reads these columns
-- until the store writes them (src/field/store.js jobFields).
ALTER TABLE field_jobs ADD COLUMN notes TEXT NULL;
ALTER TABLE field_jobs ADD COLUMN city VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE field_jobs ADD COLUMN state VARCHAR(100) NOT NULL DEFAULT '';
ALTER TABLE field_jobs ADD COLUMN zip VARCHAR(20) NOT NULL DEFAULT '';
