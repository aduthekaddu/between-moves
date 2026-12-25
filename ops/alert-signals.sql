-- [BM-052] Database signals for the pilot alerts and dashboard, as one JSON row.
-- db_saturation counts client sessions in every database, because they share max_connections.
-- Autovacuum and parallel workers have slots of their own. A role without pg_read_all_stats sees no
-- backend_type for the sessions of other roles, so a row with a user and a database but no type
-- counts too. That leaves autovacuum out and can still count a parallel worker.
select json_build_object(
  'outbox_age_seconds', coalesce((select extract(epoch from now()-min(created_at))
    from outbox_events where sent_at is null and failed_at is null), 0),
  'db_saturation', (select count(*)::numeric /
    nullif(current_setting('max_connections')::numeric, 0)
    from pg_stat_activity
    where backend_type = 'client backend' or (
      backend_type is null and usesysid is not null and datid is not null
    ))
)::text as signals;
