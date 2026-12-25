-- resumable
-- Roofr RX-w5-33 (2026-11-27). Additive. crm_messages.body_html: the HTML copy of an email that carries a call-to-action button
-- (the proposal email). NULL for every message made before this and for every plain text message; the plain text stays in body.
ALTER TABLE crm_messages ADD COLUMN body_html MEDIUMTEXT NULL;
