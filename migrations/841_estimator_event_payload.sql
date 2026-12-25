-- Migration 841: a payload on estimator events (Instant Estimator map-editor port, 2026-12-15).
-- The estimator's funnel events were counters only (step + session). The map editor's autosaved
-- draft — the homeowner's half-drawn roof, offered back on reload exactly as in the app — needs
-- somewhere to live: one JSON payload on the event row (step 'map_draft', session_key = the
-- submission's request key). Additive + replay-safe (IF NOT EXISTS), like 840.
ALTER TABLE field_estimator_events ADD COLUMN IF NOT EXISTS payload JSON NULL;
