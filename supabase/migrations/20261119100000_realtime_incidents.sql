-- Lets the dashboard subscribe to new incidents, violations and clips instead of
-- polling for them. Realtime applies each table's row-level security, so members
-- only receive changes for their own organisation.
alter publication supabase_realtime add table public.incidents, public.violations, public.incident_clips;
