-- resumable
-- Field Google Calendar sync, second calendar (2026-10-19). Additive; one ADD COLUMN per statement so a replay is safe. No ENGINE/CHARSET.
--   field_gcal_accounts.production_calendar_id    optional second Google calendar for job dates, crew dispatch and plan visits;
--                                                 '' = everything goes to calendar_id (appointments always do)
--   field_gcal_accounts.production_calendar_name  its display name
--   field_gcal_accounts.production_sync_token     events.list syncToken for the production calendar (calendar_id keeps sync_token)
--   field_gcal_map.calendar_id                    the calendar the event was written to, so a changed target moves it cleanly;
--                                                 '' = rows from before this migration, which live on the account's main calendar
ALTER TABLE field_gcal_accounts ADD COLUMN production_calendar_id VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE field_gcal_accounts ADD COLUMN production_calendar_name VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE field_gcal_accounts ADD COLUMN production_sync_token TEXT NULL;
ALTER TABLE field_gcal_map ADD COLUMN calendar_id VARCHAR(255) NOT NULL DEFAULT '';
