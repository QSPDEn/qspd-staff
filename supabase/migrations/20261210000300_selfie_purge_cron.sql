-- QSPD Staff, phase 1.2: automatic daily deletion of selfies older than 20 days, 120 KB upload limit.
--
-- Flow: Supabase Cron (pg_cron) -> staff.invoke_selfie_purge() -> pg_net HTTP POST ->
--       Edge Function "purge-selfies" (service role, server side) -> Storage API deletes the real files ->
--       staff.record_selfie_purge() marks attendance rows and writes a run (also on failure).
-- Attendance rows are never deleted; only the image files are.
-- Project URL and the shared secret are NOT in this file: they are stored in Supabase Vault
-- (see docs/setup-th.md). Until they exist the cron job records a failed run and does nothing else.

-- ---------------------------------------------------------------------------
-- Settings: keep selfies 20 days (user decision 10 Dec 2026); uploads at most 120 KB.
-- ---------------------------------------------------------------------------
alter table staff.settings alter column selfie_retention_days set default 20;
update staff.settings set selfie_retention_days = 20 where selfie_retention_days is null;

update storage.buckets set file_size_limit = 122880 where id = 'staff-selfies';  -- 120 KB

-- ---------------------------------------------------------------------------
-- Purge runs: who/what triggered them, and failures
-- ---------------------------------------------------------------------------
alter table staff.selfie_purge_runs
  add column trigger text not null default 'manual' check (trigger in ('manual', 'cron')),
  add column error   text,
  alter column retention_days drop not null,
  alter column cutoff_date drop not null;

-- True for calls made with the service role key (the Edge Function), never for app users.
create function staff.is_service_call() returns boolean
language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role'
$$;

create or replace function staff.selfies_due(p_limit integer default 500)
returns table (path text, used_for_clock boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (staff.is_hr() or staff.is_service_call()) then
    raise exception 'only HR may manage selfie retention' using errcode = '42501';
  end if;
  return query
    select o.name, exists (select 1 from staff.attendance_logs a where a.selfie_path = o.name)
    from storage.objects o
    where o.bucket_id = 'staff-selfies' and staff.selfie_is_due(o.name)
    order by o.created_at
    limit greatest(1, least(p_limit, 1000));
end
$$;

drop function staff.record_selfie_purge(text[]);
-- Records one purge batch. Always writes a run row (also when retention is unset or deletion failed),
-- and counts a file as deleted only if it is really gone from storage.
create function staff.record_selfie_purge(
  p_paths   text[],
  p_trigger text default 'manual',
  p_error   text default null
) returns staff.selfie_purge_runs
language plpgsql security definer set search_path = '' as $$
declare
  v_days   integer;
  v_cutoff date;
  v_run    staff.selfie_purge_runs;
  v_paths  text[] := coalesce(p_paths, '{}');
  v_gone   text[];
  v_logged integer;
  v_known  integer;
begin
  if not (staff.is_hr() or staff.is_service_call()) then
    raise exception 'only HR may manage selfie retention' using errcode = '42501';
  end if;
  if p_trigger not in ('manual', 'cron') then
    raise exception 'invalid trigger' using errcode = '22023';
  end if;
  select selfie_retention_days into v_days from staff.settings limit 1;
  v_cutoff := staff.selfie_cutoff();

  if v_cutoff is null then
    insert into staff.selfie_purge_runs (run_by, trigger, retention_days, cutoff_date, due_count, deleted_count, not_deleted, error)
    values (staff.current_employee_id(), p_trigger, null, null, cardinality(v_paths), 0, cardinality(v_paths),
            coalesce(p_error || '; ', '') || 'selfie retention is not set')
    returning * into v_run;
    return v_run;
  end if;

  select coalesce(array_agg(distinct p), '{}') into v_gone
  from unnest(v_paths) p
  where not exists (select 1 from storage.objects o where o.bucket_id = 'staff-selfies' and o.name = p);

  select count(*) into v_logged from staff.attendance_logs a
  where a.selfie_path = any (v_gone) and a.selfie_deleted_at is null;
  select count(*) into v_known from staff.attendance_logs a where a.selfie_path = any (v_gone);

  insert into staff.selfie_purge_runs (run_by, trigger, retention_days, cutoff_date, due_count, deleted_count,
                                       not_deleted, orphan_deleted, error)
  values (staff.current_employee_id(), p_trigger, v_days, v_cutoff, cardinality(v_paths), v_logged,
          cardinality(v_paths) - cardinality(v_gone), greatest(cardinality(v_gone) - v_known, 0),
          case when p_error is not null then p_error
               when cardinality(v_paths) > cardinality(v_gone) then 'some files were not deleted' end)
  returning * into v_run;

  update staff.attendance_logs
     set selfie_deleted_at = now(), selfie_purge_run = v_run.id
   where selfie_path = any (v_gone) and selfie_deleted_at is null;
  return v_run;
end
$$;

-- ---------------------------------------------------------------------------
-- Daily cron: 02:00 Asia/Bangkok = 19:00 UTC
-- ---------------------------------------------------------------------------
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

create function staff.invoke_selfie_purge() returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_url    text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'qspd_staff_project_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'qspd_staff_purge_secret';
  if v_url is null or v_secret is null then
    insert into staff.selfie_purge_runs (trigger, due_count, deleted_count, not_deleted, error)
    values ('cron', 0, 0, 0, 'cron is not configured: vault secrets qspd_staff_project_url / qspd_staff_purge_secret missing');
    return null;
  end if;
  return net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/purge-selfies',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-purge-secret', v_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
end
$$;

select cron.schedule('qspd-staff-purge-selfies', '0 19 * * *', 'select staff.invoke_selfie_purge()');

revoke all on function staff.is_service_call(), staff.selfies_due(integer),
  staff.record_selfie_purge(text[], text, text), staff.invoke_selfie_purge() from public, anon;
grant execute on function staff.is_service_call(), staff.selfies_due(integer),
  staff.record_selfie_purge(text[], text, text) to authenticated, service_role;
-- invoke_selfie_purge is for the cron job (postgres) only.
revoke all on function staff.invoke_selfie_purge() from authenticated, service_role;
