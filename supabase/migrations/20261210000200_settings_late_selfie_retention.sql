-- QSPD Staff, phase 1.1: system settings, late marking, selfie retention with a deletion record.
-- Touches only schema "staff" and adds one more "qspd_staff_*" policy limited to bucket 'staff-selfies'.
-- Lateness is only recorded; nothing here deducts pay.

-- ---------------------------------------------------------------------------
-- Settings (one row)
-- ---------------------------------------------------------------------------
create table staff.settings (
  id                    uuid primary key default gen_random_uuid(),
  singleton             boolean not null default true unique check (singleton),
  -- All dates and times are Asia/Bangkok. Fixed: work_date and late marking depend on it.
  timezone              text not null default 'Asia/Bangkok' check (timezone = 'Asia/Bangkok'),
  -- Clock-in at exactly this time (to the second) is on time; one second later is late.
  work_start_time       time(0) not null default '08:30:00',
  -- Selfies older than this many days (by work date) may be deleted. Null = keep, nothing is deleted.
  selfie_retention_days integer check (selfie_retention_days between 1 and 3650),
  updated_at            timestamptz not null default now(),
  updated_by            uuid references staff.employees (id)
);
insert into staff.settings default values;

create trigger touch before update on staff.settings
  for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.settings
  for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.settings
  for each row execute function staff.block_change();

create function staff.settings_set_actor() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.updated_by := staff.current_employee_id();
  return new;
end
$$;
create trigger set_actor before update on staff.settings
  for each row execute function staff.settings_set_actor();

alter table staff.settings enable row level security;
create policy settings_read on staff.settings for select to authenticated
  using (staff.current_employee_id() is not null);
-- Only admin changes system settings.
create policy settings_update on staff.settings for update to authenticated
  using (staff.my_role() = 'admin') with check (staff.my_role() = 'admin');
grant select, update (work_start_time, selfie_retention_days) on staff.settings to authenticated;
grant all on staff.settings to service_role;

-- ---------------------------------------------------------------------------
-- Attendance: late snapshot + selfie deletion record
-- ---------------------------------------------------------------------------
create table staff.selfie_purge_runs (
  id              uuid primary key default gen_random_uuid(),
  run_at          timestamptz not null default now(),
  run_by          uuid references staff.employees (id),
  retention_days  integer not null,
  cutoff_date     date not null,          -- selfies with work_date before this date were due
  due_count       integer not null,
  deleted_count   integer not null,
  not_deleted     integer not null,       -- still present in storage after the run
  orphan_deleted  integer not null default 0  -- uploads never used for a clock-in (e.g. abandoned)
);
alter table staff.selfie_purge_runs enable row level security;
create policy purge_runs_read on staff.selfie_purge_runs for select to authenticated using (staff.is_hr());
grant select on staff.selfie_purge_runs to authenticated;
grant all on staff.selfie_purge_runs to service_role;
create trigger append_only before update or delete on staff.selfie_purge_runs
  for each row execute function staff.block_change();

alter table staff.attendance_logs
  add column work_start_time   time(0),   -- rule in force at clock-in time (kept even if settings change)
  add column late_seconds      integer check (late_seconds >= 0),  -- only for accepted clock-ins
  add column selfie_deleted_at timestamptz,
  add column selfie_purge_run  uuid references staff.selfie_purge_runs (id);

-- Rows stay immutable except: void fields, and the one-time selfie deletion mark.
create or replace function staff.attendance_only_void() returns trigger
language plpgsql set search_path = '' as $$
declare
  allowed constant text[] := array['voided_at', 'voided_by', 'void_reason', 'selfie_deleted_at', 'selfie_purge_run'];
begin
  if (to_jsonb(new) - allowed) is distinct from (to_jsonb(old) - allowed) then
    raise exception 'attendance logs can only be voided, not edited';
  end if;
  if old.voided_at is not null and
     (new.voided_at, new.voided_by, new.void_reason) is distinct from (old.voided_at, old.voided_by, old.void_reason) then
    raise exception 'attendance log % is already voided', old.id;
  end if;
  if old.selfie_deleted_at is not null and
     (new.selfie_deleted_at, new.selfie_purge_run) is distinct from (old.selfie_deleted_at, old.selfie_purge_run) then
    raise exception 'selfie deletion is already recorded for %', old.id;
  end if;
  return new;
end
$$;

-- Same as phase 1, plus: snapshot of work_start_time and late_seconds for accepted clock-ins.
create or replace function staff.clock_in_out(
  p_kind        staff.clock_kind,
  p_latitude    double precision,
  p_longitude   double precision,
  p_accuracy_m  double precision,
  p_selfie_path text,
  p_device_time timestamptz default null,
  p_user_agent  text default null
) returns staff.attendance_logs
language plpgsql security definer set search_path = '' as $$
declare
  v_emp     staff.employees;
  v_site    record;
  v_reason  text;
  v_start   time(0);
  v_local   time(0);
  v_late    integer;
  v_row     staff.attendance_logs;
begin
  select * into v_emp from staff.employees where user_id = auth.uid() and active;
  if not found then
    raise exception 'no active employee record for this login' using errcode = '42501';
  end if;

  if p_latitude is null or p_longitude is null or p_accuracy_m is null
     or p_latitude not between -90 and 90 or p_longitude not between -180 and 180
     or p_accuracy_m < 0 then
    raise exception 'invalid location' using errcode = '22023';
  end if;

  if p_selfie_path is null
     or (storage.foldername(p_selfie_path))[1] is distinct from auth.uid()::text
     or not exists (
       select 1 from storage.objects o
       where o.bucket_id = 'staff-selfies' and o.name = p_selfie_path
         and o.owner_id = auth.uid()::text
         and o.created_at > now() - interval '10 minutes')
  then
    raise exception 'selfie not found; take the photo again' using errcode = '22023';
  end if;

  if exists (select 1 from staff.attendance_logs where selfie_path = p_selfie_path) then
    raise exception 'this selfie was already used' using errcode = '22023';
  end if;

  select s.*, staff.distance_m(p_latitude, p_longitude, s.latitude, s.longitude) as dist
    into v_site
  from staff.work_sites s
  where s.active and (v_emp.work_site_id is null or s.id = v_emp.work_site_id)
  order by dist
  limit 1;

  if not found then
    v_reason := 'no_site';
  elsif p_accuracy_m > v_site.max_accuracy_m then
    v_reason := 'low_accuracy';
  elsif v_site.dist > v_site.radius_m then
    v_reason := 'outside_area';
  elsif exists (
    select 1 from staff.attendance_logs a
    where a.employee_id = v_emp.id and a.kind = p_kind and a.status = 'accepted'
      and a.voided_at is null and a.recorded_at > now() - interval '2 minutes')
  then
    v_reason := 'duplicate';
  end if;

  select work_start_time into v_start from staff.settings limit 1;
  -- Whole seconds in Bangkok: 08:30:00.999 is still 08:30:00 (on time); 08:30:01 is late.
  v_local := date_trunc('second', now() at time zone 'Asia/Bangkok')::time;
  if p_kind = 'in' and v_reason is null then
    v_late := greatest(0, extract(epoch from (v_local - v_start))::integer);
  end if;

  insert into staff.attendance_logs (
    employee_id, kind, status, reject_reason, work_date, device_time,
    latitude, longitude, accuracy_m, site_id, distance_m, selfie_path, user_agent,
    work_start_time, late_seconds)
  values (
    v_emp.id, p_kind,
    case when v_reason is null then 'accepted' else 'rejected' end::staff.clock_status,
    v_reason, staff.bangkok_today(), p_device_time,
    p_latitude, p_longitude, p_accuracy_m,
    v_site.id, round(v_site.dist)::integer, p_selfie_path, left(p_user_agent, 300),
    case when p_kind = 'in' then v_start end, v_late)
  returning * into v_row;
  return v_row;
end
$$;

-- ---------------------------------------------------------------------------
-- Selfie retention
-- Supabase blocks deleting storage files with SQL, so the app deletes them through the Storage API:
--   1. staff.selfies_due()            -> list of files past retention (HR/admin)
--   2. storage remove(paths)          -> allowed only for files that are due (policy below)
--   3. staff.record_selfie_purge(...) -> checks which files are really gone, marks the logs, writes the run
-- ---------------------------------------------------------------------------

create function staff.selfie_cutoff() returns date
language sql stable security definer set search_path = '' as $$
  select staff.bangkok_today() - s.selfie_retention_days
  from staff.settings s where s.selfie_retention_days is not null
$$;

-- True when this file in staff-selfies is past retention.
create function staff.selfie_is_due(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case
    when staff.selfie_cutoff() is null then false
    when exists (select 1 from staff.attendance_logs a where a.selfie_path = p_name)
      then exists (select 1 from staff.attendance_logs a
                   where a.selfie_path = p_name and a.work_date < staff.selfie_cutoff())
    else exists (select 1 from storage.objects o
                 where o.bucket_id = 'staff-selfies' and o.name = p_name
                   and (o.created_at at time zone 'Asia/Bangkok')::date < staff.selfie_cutoff())
  end
$$;

create function staff.selfies_due(p_limit integer default 500)
returns table (path text, used_for_clock boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not staff.is_hr() then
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

create function staff.record_selfie_purge(p_paths text[]) returns staff.selfie_purge_runs
language plpgsql security definer set search_path = '' as $$
declare
  v_days   integer;
  v_cutoff date;
  v_run    staff.selfie_purge_runs;
  v_gone   text[];
  v_logged integer;
  v_orphan integer;
begin
  if not staff.is_hr() then
    raise exception 'only HR may manage selfie retention' using errcode = '42501';
  end if;
  select selfie_retention_days into v_days from staff.settings limit 1;
  v_cutoff := staff.selfie_cutoff();
  if v_cutoff is null then
    raise exception 'selfie retention is not set' using errcode = '22023';
  end if;

  -- Only count files that were requested AND are really gone from storage.
  select coalesce(array_agg(distinct p), '{}') into v_gone
  from unnest(coalesce(p_paths, '{}')) p
  where not exists (select 1 from storage.objects o where o.bucket_id = 'staff-selfies' and o.name = p);

  select count(*) into v_logged from staff.attendance_logs a
  where a.selfie_path = any (v_gone) and a.selfie_deleted_at is null;
  v_orphan := cardinality(v_gone) - (select count(*) from staff.attendance_logs a where a.selfie_path = any (v_gone));

  insert into staff.selfie_purge_runs (run_by, retention_days, cutoff_date, due_count, deleted_count, not_deleted, orphan_deleted)
  values (staff.current_employee_id(), v_days, v_cutoff,
          cardinality(coalesce(p_paths, '{}')), v_logged,
          cardinality(coalesce(p_paths, '{}')) - cardinality(v_gone), greatest(v_orphan, 0))
  returning * into v_run;

  update staff.attendance_logs
     set selfie_deleted_at = now(), selfie_purge_run = v_run.id
   where selfie_path = any (v_gone) and selfie_deleted_at is null;
  return v_run;
end
$$;

revoke all on function staff.selfie_cutoff(), staff.selfie_is_due(text), staff.selfies_due(integer),
  staff.record_selfie_purge(text[]), staff.settings_set_actor() from public, anon;
grant execute on function staff.selfie_cutoff(), staff.selfie_is_due(text), staff.selfies_due(integer),
  staff.record_selfie_purge(text[]) to authenticated, service_role;

create policy qspd_staff_selfie_delete_expired on storage.objects for delete to authenticated
  using (bucket_id = 'staff-selfies' and staff.is_hr() and staff.selfie_is_due(name));
