-- [BM-052] Database signals for the pilot alerts and dashboard, as one JSON row.
-- db_saturation counts client sessions in every database, because they share max_connections.
-- Autovacuum and parallel workers have slots of their own.
select json_build_object(
  'outbox_age_seconds', coalesce((select extract(epoch from now()-min(created_at))
    from outbox_events where sent_at is null and failed_at is null), 0),
  'db_saturation', (select count(*)::numeric /
    nullif(current_setting('max_connections')::numeric, 0)
    from pg_stat_activity where backend_type = 'client backend')
)::text as signals;
