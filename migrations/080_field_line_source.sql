-- resumable
-- Which path wrote a costing or A/P line (app, import, chat, sheet), so a re-pasted sheet tab can skip lines it already imported.
ALTER TABLE field_costs ADD COLUMN source VARCHAR(12) NOT NULL DEFAULT 'app';
ALTER TABLE field_ap ADD COLUMN source VARCHAR(12) NOT NULL DEFAULT 'app';
