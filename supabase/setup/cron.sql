-- Run once in the SQL editor, NOT as a migration (it contains your secret).
-- Needs the extensions pg_cron and pg_net (Database → Extensions).
--
-- 1) Store project URL and cron secret in Vault. Names are unique: running
--    this a second time fails. To change a value later use
--    vault.update_secret((select id from vault.secrets where name = '…'), '<new value>').
select vault.create_secret('https://<project-ref>.supabase.co', 'geo_project_url');
select vault.create_secret('<same value as GEO_CRON_SECRET>', 'geo_cron_secret');

-- 2) Weekly run: Thursday 05:00 UTC. Change the schedule as you like.
select cron.schedule('geo-tracker-weekly', '0 5 * * 4', $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'geo_project_url')
               || '/functions/v1/geo-tracker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'geo_cron_secret')),
    body    := '{"mode":"dispatch"}'::jsonb,
    timeout_milliseconds := 5000);
$$);

-- 3) Self-healing every 10 minutes: frees stuck jobs and finishes the run.
--    Costs nothing when the queue is empty. Also drops queue rows after 60 days.
select cron.schedule('geo-tracker-resume', '*/10 * * * *', $$
  delete from public.geo_queue where status in ('done','error') and created_at < now() - interval '60 days';
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'geo_project_url')
               || '/functions/v1/geo-tracker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'geo_cron_secret')),
    body    := '{"mode":"resume"}'::jsonb,
    timeout_milliseconds := 5000);
$$);
