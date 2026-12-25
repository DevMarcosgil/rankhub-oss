-- resumable
-- GHL parity wave 8, W8.3 (D-A4-121): Skool import by CSV. Additive: one nullable column, nothing existing is touched.
--   mem_posts.imported_from   'skool-csv' on a post the CSV import made, so a re-run skips it and the page can say where it came from.
ALTER TABLE mem_posts ADD COLUMN imported_from VARCHAR(40) NULL;
