-- resumable
-- GoHighLevel parity W8.4 (member portal: per-app switches, favicon, language, appointments). Additive: five nullable or defaulted columns on
-- mem_settings, one ADD COLUMN per statement. Nothing existing is touched; every new column is read only behind CRM_MEMBERS_PORTAL_W84=1.
--   mem_settings.app_courses        1 = the portal shows courses (default 1, so an existing portal is unchanged)
--   mem_settings.app_communities    1 = the portal shows communities (default 1)
--   mem_settings.app_appointments   1 = the portal shows the member's upcoming appointments (default 0)
--   mem_settings.favicon_url        https link for the portal's browser icon (NULL = the built-in icon)
--   mem_settings.language           BCP 47 language tag for the portal page's lang attribute (NULL = en)
ALTER TABLE mem_settings ADD COLUMN app_courses TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_settings ADD COLUMN app_communities TINYINT NOT NULL DEFAULT 1;
ALTER TABLE mem_settings ADD COLUMN app_appointments TINYINT NOT NULL DEFAULT 0;
ALTER TABLE mem_settings ADD COLUMN favicon_url VARCHAR(500) NULL;
ALTER TABLE mem_settings ADD COLUMN language VARCHAR(10) NULL;
