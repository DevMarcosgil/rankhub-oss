-- resumable
-- GoHighLevel parity W1.7 (D-A1-101, language). Additive and replay-safe: new columns with defaults, no existing row is rewritten.
--   workspaces.language            the platform language the app is shown in for everyone in the workspace ('en' = English, the default)
--   workspaces.outbound_language   the language dates and times print in when a message uses {{appointment.*}} or {{right_now.*}} merge fields
--   users.language                 one person's own choice; NULL = follow the workspace
ALTER TABLE workspaces ADD COLUMN language VARCHAR(8) NOT NULL DEFAULT 'en';
ALTER TABLE workspaces ADD COLUMN outbound_language VARCHAR(8) NOT NULL DEFAULT 'en';
ALTER TABLE users ADD COLUMN language VARCHAR(8) NULL;
