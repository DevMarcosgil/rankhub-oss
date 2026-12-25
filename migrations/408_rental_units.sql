-- GoHighLevel parity W3.3 (rental inventory, D-A2-094). Additive: one column with a default, so every existing listing stays one unit.
-- Read only when CRM_RENTAL_UNITS=1; with the flag off the code never reads or writes it.
ALTER TABLE crm_rental_listings ADD COLUMN units INT NOT NULL DEFAULT 1;
