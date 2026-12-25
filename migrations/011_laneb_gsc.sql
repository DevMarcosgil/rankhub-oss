-- Lane B: Search Console links CSV import stores the count of linking pages per linking site.
ALTER TABLE link_rows ADD COLUMN backlinks INT NULL;
