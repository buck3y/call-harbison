-- The visit behind a request: a summary the visitor's browser sent with the form (pages read in order with their
-- active time, how the visit arrived, tools used), rebuilt field by field by api/leads.js (lib/analytics-store.js
-- cleanJourney, which documents the shape) and capped at 4 KB. Written by a separate update after the lead itself is
-- stored; null when the browser does not record statistics (Do Not Track, Global Privacy Control, the opt-out, a
-- declined banner) or when that update failed. Additive and safe to re-run.
alter table public.leads add column if not exists journey jsonb;
