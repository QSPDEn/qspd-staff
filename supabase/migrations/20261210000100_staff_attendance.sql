-- QSPD Staff, phase 1: employees, work sites, geofenced clock-in/out with selfie.
--
-- Everything lives in its own schema "staff" and its own storage bucket "staff-selfies",
-- so nothing here reads or changes tables, buckets or policies of any other system.
-- Objects this migration creates OUTSIDE schema "staff":
--   * storage bucket  'staff-selfies' (private)
--   * 3 policies on storage.objects, all named "qspd_staff_*" and all limited to bucket 'staff-selfies'
-- It never alters auth.users and adds no triggers outside schema "staff".
-- Access rule: a logged-in user sees nothing unless an ACTIVE row in staff.employees is linked to them.

create schema if not exists staff;
revoke all on schema staff from public, anon;
grant usage on schema staff to authenticated, service_role;

create type staff.role as enum ('employee', 'supervisor', 'hr', 'admin');
create type staff.clock_kind as enum ('in', 'out');
create type staff.clock_status as enum ('accepted', 'rejected');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table staff.work_sites (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (length(trim(name)) > 0),
  latitude        double precision not null check (latitude between -90 and 90),
  longitude       double precision not null check (longitude between -180 and 180),
  -- Clock-in is allowed only when the phone's position is within radius_m of the site.
  radius_m        integer not null default 150 check (radius_m between 20 and 5000),
  -- Reject positions the phone itself reports as less precise than this.
  max_accuracy_m  integer not null default 100 check (max_accuracy_m between 5 and 1000),
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table staff.employees (
  id             uuid primary key default gen_random_uuid(),
  employee_code  text not null unique check (length(trim(employee_code)) > 0),
  full_name      text not null check (length(trim(full_name)) > 0),
  nickname       text,
  -- Login e-mail. Staff without e-mail get "<code>@<login domain>" (see app/.env.example).
  email          text unique check (email is null or email = lower(trim(email))),
  user_id        uuid unique references auth.users (id) on delete set null,
  role           staff.role not null default 'employee',
  department     text,
  -- If set, the employee may clock only at this site; if null, at any active site.
  work_site_id   uuid references staff.work_sites (id),
  active         boolean not null default true,
  hired_on       date,
  left_on        date,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check (left_on is null or hired_on is null or left_on >= hired_on)
);
create index on staff.employees (department);

create table staff.attendance_logs (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references staff.employees (id),
  kind           staff.clock_kind not null,
  status         staff.clock_status not null,
  reject_reason  text,
  -- Server clock, never the phone's clock.
  recorded_at    timestamptz not null default now(),
  work_date      date not null,                   -- date in Asia/Bangkok
  device_time    timestamptz,                     -- phone clock, for reference only
  latitude       double precision not null,
  longitude      double precision not null,
  accuracy_m     real not null,
  site_id        uuid references staff.work_sites (id),
  distance_m     integer,
  selfie_path    text not null unique,
  user_agent     text,
  voided_at      timestamptz,
  voided_by      uuid references staff.employees (id),
  void_reason    text,
  check ((status = 'rejected') = (reject_reason is not null)),
  check ((voided_at is null) = (void_reason is null))
);
create index on staff.attendance_logs (work_date, employee_id);
create index on staff.attendance_logs (employee_id, recorded_at desc);

create table staff.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_user  uuid,            -- auth.uid(); null = SQL editor / service key
  table_name  text not null,
  row_id      uuid,
  action      text not null,
  old_data    jsonb,
  new_data    jsonb
);
create index on staff.audit_log (table_name, row_id);

-- ---------------------------------------------------------------------------
-- Helper functions (SECURITY DEFINER so RLS policies can call them without recursion)
-- ---------------------------------------------------------------------------

create function staff.current_employee_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select e.id from staff.employees e
  where e.user_id = auth.uid() and e.active
$$;

create function staff.my_role() returns staff.role
language sql stable security definer set search_path = '' as $$
  select e.role from staff.employees e
  where e.user_id = auth.uid() and e.active
$$;

create function staff.is_hr() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(staff.my_role() in ('hr', 'admin'), false)
$$;

-- Self, HR/admin, or a supervisor of the same (non-empty) department.
create function staff.can_view_employee(p_employee_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from staff.employees me
    join staff.employees target on target.id = p_employee_id
    where me.user_id = auth.uid() and me.active
      and (
        me.id = target.id
        or me.role in ('hr', 'admin')
        or (me.role = 'supervisor' and me.department is not null
            and me.department = target.department)
      )
  )
$$;

-- Same check for a selfie object; the first folder of the object name is the owner's auth uid.
create function staff.can_view_selfie(p_object_name text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_emp   uuid;
begin
  begin
    v_owner := (storage.foldername(p_object_name))[1]::uuid;
  exception when others then
    return false;
  end;
  if v_owner = auth.uid() then
    return staff.current_employee_id() is not null;
  end if;
  select id into v_emp from staff.employees where user_id = v_owner;
  return v_emp is not null and staff.can_view_employee(v_emp);
end
$$;

create function staff.distance_m(lat1 double precision, lng1 double precision,
                                 lat2 double precision, lng2 double precision)
returns double precision
language sql immutable parallel safe set search_path = '' as $$
  -- Haversine, mean Earth radius 6,371,008.8 m.
  select 2 * 6371008.8 * asin(sqrt(
      power(sin(radians(lat2 - lat1) / 2), 2)
    + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
  ))
$$;

create function staff.bangkok_today() returns date
language sql stable set search_path = '' as $$
  select (now() at time zone 'Asia/Bangkok')::date
$$;

-- ---------------------------------------------------------------------------
-- Triggers: timestamps, audit, protection rules
-- ---------------------------------------------------------------------------

create function staff.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end
$$;
create trigger touch before update on staff.work_sites
  for each row execute function staff.touch_updated_at();
create trigger touch before update on staff.employees
  for each row execute function staff.touch_updated_at();

-- Trims and lower-cases e-mail and code spacing before checks run (trigger names sort first).
create function staff.normalize_employee() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.email := nullif(lower(trim(new.email)), '');
  new.employee_code := trim(new.employee_code);
  new.full_name := trim(new.full_name);
  return new;
end
$$;
create trigger a_normalize before insert or update on staff.employees
  for each row execute function staff.normalize_employee();

create function staff.write_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into staff.audit_log (actor_user, table_name, row_id, action, old_data, new_data)
  values (
    auth.uid(), tg_table_name,
    coalesce(new.id, old.id),
    lower(tg_op),
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end,
    case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end
  );
  return coalesce(new, old);
end
$$;
create trigger audit after insert or update or delete on staff.work_sites
  for each row execute function staff.write_audit();
create trigger audit after insert or update or delete on staff.employees
  for each row execute function staff.write_audit();
create trigger audit after insert or update or delete on staff.attendance_logs
  for each row execute function staff.write_audit();

create function staff.block_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception '% on staff.% is not allowed', tg_op, tg_table_name;
end
$$;
-- Audit log is append-only for everybody, including the service key.
create trigger append_only before update or delete on staff.audit_log
  for each row execute function staff.block_change();
-- Attendance rows are never deleted; mistakes are voided with a reason.
create trigger no_delete before delete on staff.attendance_logs
  for each row execute function staff.block_change();

create function staff.attendance_only_void() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.voided_at is not null then
    raise exception 'attendance log % is already voided', old.id;
  end if;
  if (to_jsonb(new) - 'voided_at' - 'voided_by' - 'void_reason')
     is distinct from (to_jsonb(old) - 'voided_at' - 'voided_by' - 'void_reason') then
    raise exception 'attendance logs can only be voided, not edited';
  end if;
  return new;
end
$$;
create trigger only_void before update on staff.attendance_logs
  for each row execute function staff.attendance_only_void();

-- Role/account rules for staff.employees when changed by a logged-in user
-- (SQL editor and service key have auth.uid() = null and are not restricted here):
--   * only admin may give the roles hr/admin, or edit a row that is hr/admin;
--   * user_id may only be set by admin, or by the user linking their own verified e-mail.
create function staff.guard_employee() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_uid   uuid := auth.uid();
  v_role  staff.role;
  v_email text;
begin
  if v_uid is null then
    return new;
  end if;

  -- A user linking their own login to the row with their confirmed e-mail (staff.link_my_account).
  if tg_op = 'UPDATE' and old.user_id is null and new.user_id = v_uid
     and (to_jsonb(new) - 'user_id' - 'updated_at') = (to_jsonb(old) - 'user_id' - 'updated_at') then
    select lower(u.email) into v_email
    from auth.users u where u.id = v_uid and u.email_confirmed_at is not null;
    if new.email is not null and new.email = v_email then
      return new;
    end if;
  end if;

  v_role := staff.my_role();
  if v_role is distinct from 'admin' then
    if new.role in ('hr', 'admin') or (tg_op = 'UPDATE' and old.role in ('hr', 'admin')) then
      raise exception 'only an admin may assign HR/admin roles or edit HR/admin accounts'
        using errcode = '42501';
    end if;
    if (tg_op = 'INSERT' and new.user_id is not null)
       or (tg_op = 'UPDATE' and new.user_id is distinct from old.user_id) then
      raise exception 'login account links can only be changed by an admin' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;
create trigger guard before insert or update on staff.employees
  for each row execute function staff.guard_employee();

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table staff.work_sites      enable row level security;
alter table staff.employees       enable row level security;
alter table staff.attendance_logs enable row level security;
alter table staff.audit_log       enable row level security;

create policy sites_read on staff.work_sites for select to authenticated
  using (staff.current_employee_id() is not null);
create policy sites_insert on staff.work_sites for insert to authenticated
  with check (staff.is_hr());
create policy sites_update on staff.work_sites for update to authenticated
  using (staff.is_hr()) with check (staff.is_hr());

create policy employees_read on staff.employees for select to authenticated
  using (staff.is_hr() or staff.can_view_employee(id));
create policy employees_insert on staff.employees for insert to authenticated
  with check (staff.is_hr());
create policy employees_update on staff.employees for update to authenticated
  using (staff.is_hr()) with check (staff.is_hr());

-- No insert/update/delete policies: rows are written only by staff.clock_in_out / staff.void_attendance.
create policy attendance_read on staff.attendance_logs for select to authenticated
  using (staff.can_view_employee(employee_id));

create policy audit_read on staff.audit_log for select to authenticated
  using (staff.is_hr());

grant select, insert, update on staff.work_sites, staff.employees to authenticated;
grant select on staff.attendance_logs, staff.audit_log to authenticated;
grant all on all tables in schema staff to service_role;

-- ---------------------------------------------------------------------------
-- RPCs called by the app
-- ---------------------------------------------------------------------------

-- Links the logged-in user to the active employee row with the same confirmed e-mail.
create function staff.link_my_account() returns staff.employees
language plpgsql security definer set search_path = '' as $$
declare
  v_uid   uuid := auth.uid();
  v_email text;
  v_row   staff.employees;
begin
  if v_uid is null then
    raise exception 'not logged in';
  end if;
  select * into v_row from staff.employees where user_id = v_uid;
  if found then
    return v_row;
  end if;
  select lower(u.email) into v_email
  from auth.users u where u.id = v_uid and u.email_confirmed_at is not null;
  if v_email is null then
    return null;
  end if;
  update staff.employees set user_id = v_uid
  where email = v_email and user_id is null and active
  returning * into v_row;
  return v_row;   -- null when no employee row matches: the app shows "no access"
end
$$;

-- Records a clock-in/out. Location is checked HERE, on the server, against the work sites;
-- the selfie must already be uploaded by this user to bucket staff-selfies within the last 10 minutes.
-- Rejected attempts are stored too (status = 'rejected') so HR can see them.
create function staff.clock_in_out(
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

  -- Nearest allowed site.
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

  insert into staff.attendance_logs (
    employee_id, kind, status, reject_reason, work_date, device_time,
    latitude, longitude, accuracy_m, site_id, distance_m, selfie_path, user_agent)
  values (
    v_emp.id, p_kind,
    case when v_reason is null then 'accepted' else 'rejected' end::staff.clock_status,
    v_reason, staff.bangkok_today(), p_device_time,
    p_latitude, p_longitude, p_accuracy_m,
    v_site.id, round(v_site.dist)::integer, p_selfie_path, left(p_user_agent, 300))
  returning * into v_row;
  return v_row;
end
$$;

create function staff.void_attendance(p_id uuid, p_reason text) returns staff.attendance_logs
language plpgsql security definer set search_path = '' as $$
declare
  v_row staff.attendance_logs;
begin
  if not staff.is_hr() then
    raise exception 'only HR may void attendance' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  update staff.attendance_logs
     set voided_at = now(), voided_by = staff.current_employee_id(), void_reason = trim(p_reason)
   where id = p_id
  returning * into v_row;
  if not found then
    raise exception 'attendance log not found';
  end if;
  return v_row;
end
$$;

revoke all on all functions in schema staff from public, anon;
grant execute on all functions in schema staff to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Private storage bucket for selfies: <auth uid>/<yyyy-mm-dd>/<random>.jpg
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('staff-selfies', 'staff-selfies', false, 1048576, array['image/jpeg', 'image/webp'])
on conflict (id) do nothing;

create policy qspd_staff_selfie_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'staff-selfies'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
    and (select staff.current_employee_id()) is not null
  );

create policy qspd_staff_selfie_read on storage.objects for select to authenticated
  using (bucket_id = 'staff-selfies' and staff.can_view_selfie(name));

-- No update/delete policies: a selfie cannot be replaced or removed from the app.
