-- QSPD Staff: face-scan kiosk clock-in, PROTOTYPE (14 Dec 2026).
--
-- A shared kiosk phone (iPhone 7 in Safari) computes a face template (embedding) ON THE PHONE and sends only
-- that template to staff.kiosk_identify. The 1:N comparison runs HERE, on the server, against templates that
-- the kiosk can never read. A confirmed match is written to the EXISTING staff.attendance_logs table.
--
-- Safety rules built in:
--   * Feature flag staff.face_settings.enabled = false by default: every kiosk RPC refuses until an admin turns it on.
--   * The existing clock-in (staff.clock_in_out), geofence rules, work_start_time/late rule, holidays,
--     selfie retention and payroll are NOT changed.
--   * A kiosk is its own login account, registered by an admin, bound to ONE work site, never an employee and
--     never HR. It can be revoked at once.
--   * No "nearest person" fallback: a match needs similarity >= min_similarity AND a margin over the next person.
--   * Templates live in staff.face_templates, encrypted with pgcrypto (key in Supabase Vault), separate from
--     the evidence photos (bucket staff-selfies, deleted after 20 days as before). No enrolment photo is stored.
--   * Biometric numbers never go into staff.audit_log; staff.face_audit records who did what, without templates.
--   * A failed or uncertain scan writes nothing to attendance_logs; it can never become an absence or a deduction.
--
-- Objects outside schema "staff": one Vault secret 'qspd_face_template_key' (random, generated in the database)
-- and one storage policy "qspd_staff_kiosk_photo_insert" limited to bucket 'staff-selfies'.
-- Roll back: supabase/rollback/20261214000100_face_kiosk_prototype_down.sql (keeps attendance history).

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Settings (one row). Thresholds are TEMPORARY defaults and must be calibrated on the real kiosk.
-- ---------------------------------------------------------------------------
create table staff.face_settings (
  id                      uuid primary key default gen_random_uuid(),
  singleton               boolean not null default true unique check (singleton),
  enabled                 boolean not null default false,
  model_id                text not null default 'human-3.3.6-faceres',
  embedding_dims          integer not null default 1024 check (embedding_dims between 64 and 4096),
  -- Cosine similarity (-1..1) needed to accept the best person.
  min_similarity          real not null default 0.75 check (min_similarity between 0 and 1),
  -- Best person must beat the best OTHER person by at least this much, else "ambiguous".
  min_margin              real not null default 0.08 check (min_margin between 0 and 1),
  -- An enrolment this close to another employee's template goes to review instead of being activated.
  duplicate_similarity    real not null default 0.65 check (duplicate_similarity between 0 and 1),
  -- Samples of one enrolment must agree with each other at least this much (catches two people mixed up).
  min_sample_consistency  real not null default 0.60 check (min_sample_consistency between 0 and 1),
  min_samples             integer not null default 3 check (min_samples between 1 and 10),
  match_ttl_seconds       integer not null default 60 check (match_ttl_seconds between 10 and 300),
  require_liveness        boolean not null default true,
  -- What the kiosk asks the person to do before identifying (admin choice):
  --  'quick'     = one face, straight, held still ~1 s (fast; WEAKER against a photo/video held up)
  --  'head_turn' = also turn the head on a random prompt (slower; still NOT reliable anti-spoofing)
  -- Neither is proof of a live person: every kiosk must be supervised (see docs/face-kiosk-th.md).
  liveness_method         text not null default 'quick' check (liveness_method in ('quick', 'head_turn')),
  max_identify_per_minute integer not null default 30 check (max_identify_per_minute between 1 and 600),
  -- Retention (PROPOSED policy, see docs/face-biometric-notice-th.md; deleted daily by staff.face_purge_expired):
  -- templates of a person who left: this many days after left_on (or after being set inactive).
  retention_days_after_leaving integer not null default 7 check (retention_days_after_leaving between 0 and 30),
  -- an enrolment nobody reviewed within this many days is closed and its templates deleted.
  pending_review_days     integer not null default 30 check (pending_review_days between 1 and 365),
  -- identify attempts (scores, top candidates) older than this are deleted; ones used by an attendance row or a
  -- fallback request are kept as evidence but their candidate list / device reports are cleared.
  match_log_days          integer not null default 90 check (match_log_days between 7 and 365),
  updated_at              timestamptz not null default now(),
  updated_by              uuid references staff.employees (id)
);
insert into staff.face_settings default values;
create trigger touch before update on staff.face_settings
  for each row execute function staff.touch_updated_at();
create trigger set_actor before update on staff.face_settings
  for each row execute function staff.settings_set_actor();
create trigger audit after insert or update or delete on staff.face_settings
  for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.face_settings
  for each row execute function staff.block_change();
alter table staff.face_settings enable row level security;
create policy face_settings_read on staff.face_settings for select to authenticated using (staff.is_hr());
create policy face_settings_update on staff.face_settings for update to authenticated
  using (staff.my_role() = 'admin') with check (staff.my_role() = 'admin');
grant select, update (enabled, min_similarity, min_margin, duplicate_similarity, min_sample_consistency,
  min_samples, match_ttl_seconds, require_liveness, liveness_method, max_identify_per_minute,
  retention_days_after_leaving, pending_review_days, match_log_days) on staff.face_settings to authenticated;
grant all on staff.face_settings to service_role;

-- ---------------------------------------------------------------------------
-- Who may enrol faces / review enrolments and fallback requests (granted by an admin; admin always may).
-- ---------------------------------------------------------------------------
create table staff.face_operators (
  employee_id  uuid primary key references staff.employees (id),
  can_enroll   boolean not null default false,
  can_review   boolean not null default false,
  granted_by   uuid references staff.employees (id),
  granted_at   timestamptz not null default now()
);
alter table staff.face_operators enable row level security;
create policy face_operators_read on staff.face_operators for select to authenticated using (staff.is_hr());
grant select on staff.face_operators to authenticated;
grant all on staff.face_operators to service_role;
-- Changes are written to staff.face_audit by staff.face_set_operator (this table has no "id" for write_audit).

create function staff.face_can(p_what text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    staff.my_role() = 'admin'
    or exists (
      select 1 from staff.face_operators o
      join staff.employees e on e.id = o.employee_id and e.active and e.user_id = auth.uid()
      where (p_what = 'enroll' and o.can_enroll) or (p_what = 'review' and o.can_review)),
    false)
$$;

-- ---------------------------------------------------------------------------
-- Kiosk devices
-- ---------------------------------------------------------------------------
create table staff.kiosk_devices (
  id              uuid primary key default gen_random_uuid(),
  name            text not null unique check (length(trim(name)) > 0),
  user_id         uuid not null unique references auth.users (id),
  site_id         uuid not null references staff.work_sites (id),
  -- The person responsible for watching this kiosk (on-device liveness is NOT proof; see docs/face-kiosk-th.md).
  -- A kiosk without an active supervisor refuses to identify or clock.
  supervisor_id   uuid references staff.employees (id),
  active          boolean not null default true,
  registered_by   uuid references staff.employees (id),
  registered_at   timestamptz not null default now(),
  revoked_at      timestamptz,
  revoked_by      uuid references staff.employees (id),
  revoke_reason   text,
  check ((revoked_at is null) = (revoke_reason is null)),
  check (revoked_at is null or not active)
);
alter table staff.kiosk_devices enable row level security;
create policy kiosk_devices_read on staff.kiosk_devices for select to authenticated using (staff.is_hr());
grant select on staff.kiosk_devices to authenticated;
grant all on staff.kiosk_devices to service_role;
create trigger audit after insert or update or delete on staff.kiosk_devices
  for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.kiosk_devices
  for each row execute function staff.block_change();

create function staff.current_kiosk_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select k.id from staff.kiosk_devices k
  where k.user_id = auth.uid() and k.active and k.revoked_at is null
$$;

-- A login cannot be both an employee and a kiosk (a kiosk must never inherit someone's rights).
create function staff.guard_kiosk_employee_link() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'employees' then
    if new.user_id is not null and exists (select 1 from staff.kiosk_devices k where k.user_id = new.user_id) then
      raise exception 'this login belongs to a kiosk device and cannot be linked to an employee' using errcode = '42501';
    end if;
  else
    if exists (select 1 from staff.employees e where e.user_id = new.user_id) then
      raise exception 'this login belongs to an employee and cannot be a kiosk device' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;
create trigger guard_kiosk_link before insert or update of user_id on staff.employees
  for each row execute function staff.guard_kiosk_employee_link();
create trigger guard_kiosk_link before insert or update of user_id on staff.kiosk_devices
  for each row execute function staff.guard_kiosk_employee_link();

-- ---------------------------------------------------------------------------
-- Consent, enrolments, templates, audit
-- ---------------------------------------------------------------------------
create table staff.face_consents (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references staff.employees (id),
  notice_version  text not null check (length(trim(notice_version)) > 0),
  method          text not null check (method in ('paper_signed', 'in_app', 'other')),
  note            text,
  consented_at    timestamptz not null default now(),
  recorded_by     uuid references staff.employees (id),
  withdrawn_at    timestamptz,
  withdrawn_by    uuid references staff.employees (id),
  withdraw_reason text
);
create unique index face_consents_one_active on staff.face_consents (employee_id) where withdrawn_at is null;
alter table staff.face_consents enable row level security;
create policy face_consents_read on staff.face_consents for select to authenticated
  using (staff.is_hr() or employee_id = staff.current_employee_id());
grant select on staff.face_consents to authenticated;
grant all on staff.face_consents to service_role;
create trigger no_delete before delete on staff.face_consents
  for each row execute function staff.block_change();

create type staff.face_enrollment_status as enum
  ('active', 'pending_review', 'rejected', 'superseded', 'deleted');

create table staff.face_enrollments (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references staff.employees (id),
  consent_id      uuid not null references staff.face_consents (id),
  status          staff.face_enrollment_status not null,
  review_reason   text,           -- why it waits for review: 're_enroll', 'similar_to_other'
  similar_to      jsonb,          -- [{employee_id, similarity}] for the reviewer; no templates
  model_id        text not null,
  sample_count    integer not null,
  quality         jsonb,          -- per-sample quality summary from the phone (no image)
  created_at      timestamptz not null default now(),
  created_by      uuid references staff.employees (id),
  decided_at      timestamptz,
  decided_by      uuid references staff.employees (id),
  decision_reason text
);
create unique index face_enrollments_one_active on staff.face_enrollments (employee_id) where status = 'active';
alter table staff.face_enrollments enable row level security;
create policy face_enrollments_read on staff.face_enrollments for select to authenticated
  using (staff.is_hr() or staff.face_can('enroll') or staff.face_can('review'));
grant select on staff.face_enrollments to authenticated;
grant all on staff.face_enrollments to service_role;
create trigger no_delete before delete on staff.face_enrollments
  for each row execute function staff.block_change();

-- Templates: NO policies and NO grants for app users. Read only inside security definer functions.
-- Deleting a template is a real DELETE (no copy is kept anywhere, not even in audit tables).
create table staff.face_templates (
  id             uuid primary key default gen_random_uuid(),
  enrollment_id  uuid not null references staff.face_enrollments (id),
  employee_id    uuid not null references staff.employees (id),
  pose           text,
  embedding_enc  bytea not null,   -- pgp_sym_encrypt(unit-length float4[] as text, Vault key)
  created_at     timestamptz not null default now()
);
create index on staff.face_templates (enrollment_id);
alter table staff.face_templates enable row level security;
revoke all on staff.face_templates from public, anon, authenticated;
grant all on staff.face_templates to service_role;

create table staff.face_audit (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  actor_user   uuid,
  actor_emp    uuid,
  action       text not null,
  employee_id  uuid,
  ref_id       uuid,
  details      jsonb    -- never a template or an image
);
create index on staff.face_audit (employee_id, at);
alter table staff.face_audit enable row level security;
create policy face_audit_read on staff.face_audit for select to authenticated using (staff.is_hr());
grant select on staff.face_audit to authenticated;
grant all on staff.face_audit to service_role;
create trigger append_only before update or delete on staff.face_audit
  for each row execute function staff.block_change();

create function staff.face_log(p_action text, p_employee uuid, p_ref uuid, p_details jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into staff.face_audit (actor_user, actor_emp, action, employee_id, ref_id, details)
  values (auth.uid(), staff.current_employee_id(), p_action, p_employee, p_ref, p_details)
$$;

-- ---------------------------------------------------------------------------
-- Match attempts (every identify call, accepted or not) and fallback requests
-- ---------------------------------------------------------------------------
create table staff.kiosk_match_attempts (
  id              uuid primary key default gen_random_uuid(),
  at              timestamptz not null default now(),
  kiosk_id        uuid not null references staff.kiosk_devices (id),
  kind            staff.clock_kind not null,
  result          text not null check (result in ('matched', 'no_match', 'ambiguous', 'no_face', 'multi_face',
                    'low_quality', 'liveness_failed', 'model_mismatch', 'rate_limited', 'no_templates')),
  employee_id     uuid references staff.employees (id),     -- only when matched
  -- The face version the match was made against. kiosk_clock re-checks that this enrolment is still active and
  -- its consent not withdrawn; a revoke, re-enrol or consent withdrawal after the scan voids the match.
  enrollment_id   uuid references staff.face_enrollments (id),
  consent_id      uuid references staff.face_consents (id),
  best_score      real,
  second_score    real,
  margin          real,
  top_candidates  jsonb,       -- top 2 {employee_id, score} for calibration (HR only)
  face_count      integer,
  model_id        text,
  quality         jsonb,
  liveness        jsonb,       -- {"source":"device","verified":false,"reported":{...}}: a gate, never proof
  supervisor_id   uuid references staff.employees (id),   -- kiosk supervisor at the time of the scan
  expires_at      timestamptz,
  used_at         timestamptz,
  user_feedback   text check (user_feedback in ('not_me', 'timeout', 'cancelled')),
  constraint match_bound_to_face check (
    result <> 'matched' or (employee_id is not null and enrollment_id is not null and consent_id is not null))
);
create index on staff.kiosk_match_attempts (kiosk_id, at desc);
alter table staff.kiosk_match_attempts enable row level security;
create policy kiosk_attempts_read on staff.kiosk_match_attempts for select to authenticated using (staff.is_hr());
grant select on staff.kiosk_match_attempts to authenticated;
grant all on staff.kiosk_match_attempts to service_role;

create table staff.kiosk_manual_requests (
  id              uuid primary key default gen_random_uuid(),
  request_id      uuid not null unique,               -- from the kiosk; a retry returns the same row
  requested_at    timestamptz not null default now(), -- server time; becomes the clock time if approved
  kiosk_id        uuid not null references staff.kiosk_devices (id),
  employee_id     uuid not null references staff.employees (id),
  kind            staff.clock_kind not null,
  attempt_id      uuid references staff.kiosk_match_attempts (id),
  photo_path      text not null unique,
  latitude        double precision not null,
  longitude       double precision not null,
  accuracy_m      real not null,
  distance_m      integer,
  location_issue  text,          -- 'low_accuracy' / 'outside_area' at request time, shown to the reviewer
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_at      timestamptz,
  decided_by      uuid references staff.employees (id),
  decision_reason text,
  -- Set when an approval was refused by the server checks: 'employee_inactive', 'no_site', 'low_accuracy',
  -- 'outside_area', 'wrong_site'. The request is then 'rejected' and no attendance row is written.
  check_failed    text,
  attendance_id   uuid references staff.attendance_logs (id),
  check ((status = 'pending') = (decided_at is null)),
  check (check_failed is null or status = 'rejected')
);
alter table staff.kiosk_manual_requests enable row level security;
create policy kiosk_manual_read on staff.kiosk_manual_requests for select to authenticated
  using (staff.is_hr() or staff.face_can('review') or employee_id = staff.current_employee_id());
grant select on staff.kiosk_manual_requests to authenticated;
grant all on staff.kiosk_manual_requests to service_role;
create trigger audit after insert or update or delete on staff.kiosk_manual_requests
  for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.kiosk_manual_requests
  for each row execute function staff.block_change();

-- ---------------------------------------------------------------------------
-- attendance_logs: how a row was verified (old rows = phone + GPS + selfie)
-- ---------------------------------------------------------------------------
alter table staff.attendance_logs
  add column verify_method     text not null default 'selfie_gps'
                               check (verify_method in ('selfie_gps', 'face_kiosk', 'kiosk_manual')),
  add column kiosk_id          uuid references staff.kiosk_devices (id),
  add column kiosk_request_id  uuid unique,
  add column match_attempt_id  uuid references staff.kiosk_match_attempts (id),
  add column manual_request_id uuid references staff.kiosk_manual_requests (id),
  add column face_model        text,
  add column face_score        real,
  add column face_margin       real,
  add column liveness          jsonb,
  add column approved_by       uuid references staff.employees (id),
  add constraint attendance_kiosk_fields check (
    (verify_method = 'selfie_gps' and kiosk_id is null)
    or (verify_method = 'face_kiosk' and kiosk_id is not null and match_attempt_id is not null)
    or (verify_method = 'kiosk_manual' and kiosk_id is not null and manual_request_id is not null
        and approved_by is not null));

-- ---------------------------------------------------------------------------
-- Template helpers (server only)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'qspd_face_template_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'),
      'qspd_face_template_key', 'QSPD Staff: encrypts face templates in staff.face_templates');
  end if;
end
$$;

create function staff.face_key() returns text
language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'qspd_face_template_key'
$$;
revoke all on function staff.face_key() from public, anon, authenticated;

-- Checks length and values, returns the vector scaled to length 1 (so a dot product = cosine similarity).
create function staff.face_unit_vector(p_values jsonb, p_dims integer) returns real[]
language plpgsql immutable set search_path = '' as $$
declare
  v real[];
  n double precision;
begin
  if p_values is null or jsonb_typeof(p_values) <> 'array' or jsonb_array_length(p_values) <> p_dims then
    raise exception 'face template must be an array of % numbers', p_dims using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_values) x where jsonb_typeof(x) <> 'number') then
    raise exception 'face template must contain only numbers' using errcode = '22023';
  end if;
  select array_agg((x)::text::real order by i) into v
  from jsonb_array_elements(p_values) with ordinality t(x, i);
  select sqrt(sum(x::double precision * x)) into n from unnest(v) x;
  if n is null or n < 1e-6 or n = 'NaN'::double precision or n = 'Infinity'::double precision then
    raise exception 'face template is empty or invalid' using errcode = '22023';
  end if;
  return array(select (x / n)::real from unnest(v) with ordinality t(x, i) order by i);
end
$$;

create function staff.face_vec(p jsonb) returns real[]
language sql immutable parallel safe set search_path = '' as $$
  select array(select x::real from jsonb_array_elements_text(p) with ordinality t(x, i) order by i)
$$;

create function staff.face_dot(a real[], b real[]) returns double precision
language sql immutable parallel safe set search_path = '' as $$
  select sum(x::double precision * y) from unnest(a, b) as t(x, y)
$$;

create function staff.face_encrypt(v real[]) returns bytea
language sql stable security definer set search_path = '' as $$
  select extensions.pgp_sym_encrypt(v::text, staff.face_key(), 'cipher-algo=aes256, s2k-mode=1')
$$;
create function staff.face_decrypt(b bytea) returns real[]
language sql stable security definer set search_path = '' as $$
  select extensions.pgp_sym_decrypt(b, staff.face_key(), 'cipher-algo=aes256')::real[]
$$;
revoke all on function staff.face_encrypt(real[]), staff.face_decrypt(bytea) from public, anon, authenticated;

-- Best similarity per employee over all ACTIVE templates of ACTIVE employees with a valid consent.
create function staff.face_scores(p_probe real[], p_exclude_employee uuid default null)
returns table (employee_id uuid, score double precision)
language sql stable security definer set search_path = '' as $$
  select t.employee_id, max(staff.face_dot(p_probe, staff.face_decrypt(t.embedding_enc)))
  from staff.face_templates t
  join staff.face_enrollments en on en.id = t.enrollment_id and en.status = 'active'
  join staff.employees e on e.id = t.employee_id and e.active
  join staff.face_consents c on c.id = en.consent_id and c.withdrawn_at is null
  where p_exclude_employee is null or t.employee_id <> p_exclude_employee
  group by t.employee_id
$$;
revoke all on function staff.face_scores(real[], uuid) from public, anon, authenticated;

create function staff.face_delete_templates(p_enrollment uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  delete from staff.face_templates where enrollment_id = p_enrollment;
  get diagnostics n = row_count;
  return n;
end
$$;
revoke all on function staff.face_delete_templates(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Admin: kiosk devices and operators
-- ---------------------------------------------------------------------------
create function staff.kiosk_register(p_name text, p_login_email text, p_site_id uuid, p_supervisor_id uuid)
returns staff.kiosk_devices
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid;
  v_row staff.kiosk_devices;
begin
  if staff.my_role() is distinct from 'admin' then
    raise exception 'only an admin may register a kiosk device' using errcode = '42501';
  end if;
  select u.id into v_uid from auth.users u where lower(u.email) = lower(trim(p_login_email));
  if v_uid is null then
    raise exception 'no login with that e-mail; create it in Supabase Authentication first' using errcode = '22023';
  end if;
  if not exists (select 1 from staff.work_sites s where s.id = p_site_id and s.active) then
    raise exception 'work site not found or inactive' using errcode = '22023';
  end if;
  if not exists (select 1 from staff.employees e where e.id = p_supervisor_id and e.active) then
    raise exception 'a kiosk needs an active employee as its supervisor' using errcode = '22023';
  end if;
  insert into staff.kiosk_devices (name, user_id, site_id, supervisor_id, registered_by)
  values (trim(p_name), v_uid, p_site_id, p_supervisor_id, staff.current_employee_id())
  returning * into v_row;
  perform staff.face_log('kiosk_register', null, v_row.id,
    jsonb_build_object('name', v_row.name, 'site_id', p_site_id, 'supervisor_id', p_supervisor_id));
  return v_row;
end
$$;

create function staff.kiosk_revoke(p_kiosk_id uuid, p_reason text) returns staff.kiosk_devices
language plpgsql security definer set search_path = '' as $$
declare v_row staff.kiosk_devices;
begin
  if not staff.is_hr() then
    raise exception 'only HR/admin may revoke a kiosk' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  update staff.kiosk_devices
     set active = false, revoked_at = now(), revoked_by = staff.current_employee_id(), revoke_reason = trim(p_reason)
   where id = p_kiosk_id and revoked_at is null
  returning * into v_row;
  if not found then
    raise exception 'kiosk not found or already revoked' using errcode = '22023';
  end if;
  perform staff.face_log('kiosk_revoke', null, p_kiosk_id, jsonb_build_object('reason', trim(p_reason)));
  return v_row;
end
$$;

-- Change who supervises a kiosk (HR/admin), with a reason.
create function staff.kiosk_set_supervisor(p_kiosk_id uuid, p_supervisor_id uuid, p_reason text)
returns staff.kiosk_devices
language plpgsql security definer set search_path = '' as $$
declare v_row staff.kiosk_devices;
begin
  if not staff.is_hr() then
    raise exception 'only HR/admin may change a kiosk supervisor' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  if not exists (select 1 from staff.employees e where e.id = p_supervisor_id and e.active) then
    raise exception 'a kiosk needs an active employee as its supervisor' using errcode = '22023';
  end if;
  update staff.kiosk_devices set supervisor_id = p_supervisor_id where id = p_kiosk_id returning * into v_row;
  if not found then
    raise exception 'kiosk not found' using errcode = '22023';
  end if;
  perform staff.face_log('kiosk_supervisor', null, p_kiosk_id,
    jsonb_build_object('supervisor_id', p_supervisor_id, 'reason', trim(p_reason)));
  return v_row;
end
$$;

create function staff.face_set_operator(p_employee_id uuid, p_can_enroll boolean, p_can_review boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if staff.my_role() is distinct from 'admin' then
    raise exception 'only an admin may grant face permissions' using errcode = '42501';
  end if;
  insert into staff.face_operators (employee_id, can_enroll, can_review, granted_by)
  values (p_employee_id, coalesce(p_can_enroll, false), coalesce(p_can_review, false), staff.current_employee_id())
  on conflict (employee_id) do update
    set can_enroll = excluded.can_enroll, can_review = excluded.can_review,
        granted_by = excluded.granted_by, granted_at = now();
  perform staff.face_log('operator_set', p_employee_id, null,
    jsonb_build_object('can_enroll', p_can_enroll, 'can_review', p_can_review));
end
$$;

-- ---------------------------------------------------------------------------
-- Consent and enrolment
-- ---------------------------------------------------------------------------
create function staff.face_record_consent(p_employee_id uuid, p_notice_version text, p_method text, p_note text default null)
returns staff.face_consents
language plpgsql security definer set search_path = '' as $$
declare v_row staff.face_consents;
begin
  if not staff.face_can('enroll') then
    raise exception 'no permission to enrol faces' using errcode = '42501';
  end if;
  if not exists (select 1 from staff.employees where id = p_employee_id and active) then
    raise exception 'employee not found or inactive' using errcode = '22023';
  end if;
  select * into v_row from staff.face_consents where employee_id = p_employee_id and withdrawn_at is null;
  if found then
    return v_row;
  end if;
  insert into staff.face_consents (employee_id, notice_version, method, note, recorded_by)
  values (p_employee_id, trim(p_notice_version), p_method, nullif(trim(p_note), ''), staff.current_employee_id())
  returning * into v_row;
  perform staff.face_log('consent_recorded', p_employee_id, v_row.id,
    jsonb_build_object('notice_version', v_row.notice_version, 'method', p_method));
  return v_row;
end
$$;

-- p_samples: [{"embedding":[...dims numbers...], "pose":"front", "quality":{...}}, ...]
-- Never overwrites: a second enrolment for the same person, or one similar to another person, waits for review.
create function staff.face_enroll(p_employee_id uuid, p_model_id text, p_samples jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s        staff.face_settings;
  v_cons   staff.face_consents;
  v_vecs   jsonb := '[]'::jsonb;   -- unit vectors, one JSON array per sample
  v_vec    real[];
  v_poses  text[] := '{}';
  v_qual   jsonb := '[]'::jsonb;
  v_item   jsonb;
  v_min    double precision := 1;
  v_sim    double precision;
  v_similar jsonb := '[]'::jsonb;
  v_status staff.face_enrollment_status := 'active';
  v_reason text;
  v_enr    staff.face_enrollments;
  i int; j int; n int;
begin
  if not staff.face_can('enroll') then
    raise exception 'no permission to enrol faces' using errcode = '42501';
  end if;
  select * into s from staff.face_settings limit 1;
  if p_model_id is distinct from s.model_id then
    raise exception 'model % does not match the configured model %', p_model_id, s.model_id using errcode = '22023';
  end if;
  if not exists (select 1 from staff.employees where id = p_employee_id and active) then
    raise exception 'employee not found or inactive' using errcode = '22023';
  end if;
  select * into v_cons from staff.face_consents where employee_id = p_employee_id and withdrawn_at is null;
  if not found then
    raise exception 'record the employee''s consent before enrolling' using errcode = '22023';
  end if;
  if jsonb_typeof(p_samples) <> 'array' or jsonb_array_length(p_samples) < s.min_samples
     or jsonb_array_length(p_samples) > 10 then
    raise exception 'need between % and 10 samples', s.min_samples using errcode = '22023';
  end if;

  n := jsonb_array_length(p_samples);
  for i in 0 .. n - 1 loop
    v_item := p_samples -> i;
    v_vec := staff.face_unit_vector(v_item -> 'embedding', s.embedding_dims);
    v_vecs := v_vecs || jsonb_build_array(to_jsonb(v_vec));
    v_poses := v_poses || coalesce(left(v_item ->> 'pose', 20), 'unknown');
    v_qual := v_qual || jsonb_build_array(coalesce(v_item -> 'quality', '{}'::jsonb));
  end loop;

  -- All samples must look like the same person.
  for i in 1 .. n loop
    for j in i + 1 .. n loop
      v_sim := staff.face_dot(staff.face_vec(v_vecs -> (i - 1)), staff.face_vec(v_vecs -> (j - 1)));
      v_min := least(v_min, v_sim);
    end loop;
  end loop;
  if n > 1 and v_min < s.min_sample_consistency then
    perform staff.face_log('enroll_rejected_inconsistent', p_employee_id, null, jsonb_build_object('min_pair', round(v_min::numeric, 3)));
    raise exception 'samples do not look like the same person (%); take them again', round(v_min::numeric, 2)
      using errcode = '22023';
  end if;

  -- Similar to anybody else already enrolled? Never bind automatically.
  for i in 1 .. n loop
    select v_similar || coalesce(jsonb_agg(jsonb_build_object('employee_id', sc.employee_id,
             'similarity', round(sc.score::numeric, 3))), '[]'::jsonb)
      into v_similar
    from staff.face_scores(staff.face_vec(v_vecs -> (i - 1)), p_employee_id) sc
    where sc.score >= s.duplicate_similarity;
  end loop;
  if jsonb_array_length(v_similar) > 0 then
    select jsonb_agg(x) into v_similar from (
      select jsonb_build_object('employee_id', e ->> 'employee_id', 'similarity', max((e ->> 'similarity')::numeric)) x
      from jsonb_array_elements(v_similar) e group by e ->> 'employee_id') q;
    v_status := 'pending_review';
    v_reason := 'similar_to_other';
  elsif exists (select 1 from staff.face_enrollments where employee_id = p_employee_id and status = 'active') then
    v_status := 'pending_review';
    v_reason := 're_enroll';
  end if;

  insert into staff.face_enrollments (employee_id, consent_id, status, review_reason, similar_to, model_id,
                                      sample_count, quality, created_by)
  values (p_employee_id, v_cons.id, v_status, v_reason, nullif(v_similar, '[]'::jsonb), s.model_id,
          n, v_qual, staff.current_employee_id())
  returning * into v_enr;

  for i in 1 .. n loop
    insert into staff.face_templates (enrollment_id, employee_id, pose, embedding_enc)
    values (v_enr.id, p_employee_id, v_poses[i], staff.face_encrypt(staff.face_vec(v_vecs -> (i - 1))));
  end loop;

  perform staff.face_log('enroll', p_employee_id, v_enr.id,
    jsonb_build_object('status', v_status, 'review_reason', v_reason, 'samples', n,
                       'min_pair', round(v_min::numeric, 3), 'similar_to', v_similar));
  return jsonb_build_object('enrollment_id', v_enr.id, 'status', v_status, 'review_reason', v_reason,
                            'similar_to', nullif(v_similar, '[]'::jsonb));
end
$$;

create function staff.face_review_enrollment(p_enrollment_id uuid, p_approve boolean, p_reason text)
returns staff.face_enrollments
language plpgsql security definer set search_path = '' as $$
declare
  v_enr staff.face_enrollments;
  v_old uuid;
begin
  if not staff.face_can('review') then
    raise exception 'no permission to review face enrolments' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  select * into v_enr from staff.face_enrollments where id = p_enrollment_id for update;
  if not found or v_enr.status <> 'pending_review' then
    raise exception 'enrolment is not waiting for review' using errcode = '22023';
  end if;
  if v_enr.created_by is not distinct from staff.current_employee_id() then
    raise exception 'the reviewer must be a different person from the one who enrolled' using errcode = '42501';
  end if;
  if p_approve then
    for v_old in select id from staff.face_enrollments
                 where employee_id = v_enr.employee_id and status = 'active' for update loop
      update staff.face_enrollments set status = 'superseded', decided_at = now(),
             decided_by = staff.current_employee_id(), decision_reason = 'replaced by ' || p_enrollment_id
       where id = v_old;
      perform staff.face_delete_templates(v_old);
    end loop;
    update staff.face_enrollments set status = 'active', decided_at = now(),
           decided_by = staff.current_employee_id(), decision_reason = trim(p_reason)
     where id = p_enrollment_id returning * into v_enr;
  else
    update staff.face_enrollments set status = 'rejected', decided_at = now(),
           decided_by = staff.current_employee_id(), decision_reason = trim(p_reason)
     where id = p_enrollment_id returning * into v_enr;
    perform staff.face_delete_templates(p_enrollment_id);
  end if;
  perform staff.face_log(case when p_approve then 'enroll_approved' else 'enroll_rejected' end,
    v_enr.employee_id, p_enrollment_id, jsonb_build_object('reason', trim(p_reason)));
  return v_enr;
end
$$;

-- Revoke: deletes every template of the employee for good. Optionally records consent withdrawal.
create function staff.face_revoke(p_employee_id uuid, p_reason text, p_withdraw_consent boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_enr uuid;
  v_deleted integer := 0;
begin
  if not (staff.face_can('enroll') or staff.face_can('review')) then
    raise exception 'no permission to manage faces' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  for v_enr in select id from staff.face_enrollments
               where employee_id = p_employee_id and status in ('active', 'pending_review') for update loop
    update staff.face_enrollments set status = 'deleted', decided_at = now(),
           decided_by = staff.current_employee_id(), decision_reason = trim(p_reason)
     where id = v_enr;
    v_deleted := v_deleted + staff.face_delete_templates(v_enr);
  end loop;
  if p_withdraw_consent then
    update staff.face_consents set withdrawn_at = now(), withdrawn_by = staff.current_employee_id(),
           withdraw_reason = trim(p_reason)
     where employee_id = p_employee_id and withdrawn_at is null;
  end if;
  perform staff.face_log('revoke', p_employee_id, null,
    jsonb_build_object('reason', trim(p_reason), 'templates_deleted', v_deleted, 'consent_withdrawn', p_withdraw_consent));
  return jsonb_build_object('templates_deleted', v_deleted, 'consent_withdrawn', p_withdraw_consent);
end
$$;

-- ---------------------------------------------------------------------------
-- The employee's own view and withdrawal (no HR needed; works even while the feature is switched off).
-- ---------------------------------------------------------------------------
create function staff.face_my_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_emp uuid := staff.current_employee_id();
  v_con staff.face_consents;
  v_enr staff.face_enrollments;
begin
  if v_emp is null then
    raise exception 'no employee record for this login' using errcode = '42501';
  end if;
  select * into v_con from staff.face_consents where employee_id = v_emp and withdrawn_at is null;
  select * into v_enr from staff.face_enrollments
   where employee_id = v_emp and status in ('active', 'pending_review') order by created_at desc limit 1;
  return jsonb_build_object(
    'consent_active', v_con.id is not null,
    'consented_at', v_con.consented_at,
    'notice_version', v_con.notice_version,
    'enrollment_status', v_enr.status,
    'templates', (select count(*) from staff.face_templates t where t.employee_id = v_emp),
    'last_withdrawn_at', (select max(c.withdrawn_at) from staff.face_consents c where c.employee_id = v_emp));
end
$$;

-- Withdraw my own consent: consent closed, enrolments deleted, templates deleted, unused matches voided,
-- all in one transaction. A kiosk confirmation running at the same moment waits and is then refused.
create function staff.face_withdraw_my_consent(p_reason text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_emp     uuid := staff.current_employee_id();
  v_enr     uuid;
  v_deleted integer := 0;
  v_cons    integer;
  v_reason  text := coalesce(nullif(trim(p_reason), ''), 'withdrawn by the employee');
begin
  if v_emp is null then
    raise exception 'no employee record for this login' using errcode = '42501';
  end if;
  perform 1 from staff.face_consents where employee_id = v_emp and withdrawn_at is null for update;
  for v_enr in select id from staff.face_enrollments
               where employee_id = v_emp and status in ('active', 'pending_review') for update loop
    update staff.face_enrollments set status = 'deleted', decided_at = now(), decided_by = v_emp,
           decision_reason = 'consent withdrawn by the employee'
     where id = v_enr;
    v_deleted := v_deleted + staff.face_delete_templates(v_enr);
  end loop;
  delete from staff.face_templates where employee_id = v_emp;   -- anything left over, e.g. a stray template
  get diagnostics v_cons = row_count;
  v_deleted := v_deleted + v_cons;
  update staff.face_consents set withdrawn_at = now(), withdrawn_by = v_emp, withdraw_reason = left(v_reason, 300)
   where employee_id = v_emp and withdrawn_at is null;
  get diagnostics v_cons = row_count;
  update staff.kiosk_match_attempts set expires_at = least(expires_at, now())
   where employee_id = v_emp and used_at is null and expires_at > now();
  perform staff.face_log('consent_withdrawn_by_employee', v_emp, null,
    jsonb_build_object('reason', left(v_reason, 300), 'templates_deleted', v_deleted, 'consents_closed', v_cons));
  return jsonb_build_object('templates_deleted', v_deleted, 'consent_withdrawn', v_cons > 0);
end
$$;

-- ---------------------------------------------------------------------------
-- Retention: daily deletion of face data past the (proposed) policy, with a result log.
-- ---------------------------------------------------------------------------
create table staff.face_purge_runs (
  id                  bigint generated always as identity primary key,
  ran_at              timestamptz not null default now(),
  ran_by              text not null,          -- 'cron' or the admin's employee id
  templates_deleted   integer not null,
  enrollments_closed  integer not null,
  attempts_deleted    integer not null,
  attempts_scrubbed   integer not null,
  details             jsonb                   -- counts per reason; never a template
);
alter table staff.face_purge_runs enable row level security;
create policy face_purge_runs_read on staff.face_purge_runs for select to authenticated using (staff.is_hr());
grant select on staff.face_purge_runs to authenticated;
grant all on staff.face_purge_runs to service_role;
create trigger append_only before update or delete on staff.face_purge_runs
  for each row execute function staff.block_change();

-- Runs from pg_cron (no login) or by an admin. Deletes rows for real (DELETE), then records what it did.
create function staff.face_purge_expired() returns staff.face_purge_runs
language plpgsql security definer set search_path = '' as $$
declare
  s          staff.face_settings;
  v_enr      record;
  v_n        integer;
  v_tpl_left integer := 0;
  v_tpl_pend integer := 0;
  v_tpl_orph integer := 0;
  v_closed_left integer := 0;
  v_closed_pend integer := 0;
  v_att_del  integer := 0;
  v_att_scr  integer := 0;
  v_run      staff.face_purge_runs;
begin
  if auth.uid() is not null and staff.my_role() is distinct from 'admin' then
    raise exception 'only an admin (or the scheduled job) may run the face data purge' using errcode = '42501';
  end if;
  select * into s from staff.face_settings limit 1;

  -- 1. People who left (or were set inactive) more than N days ago.
  for v_enr in
    select en.id, en.employee_id from staff.face_enrollments en
    join staff.employees e on e.id = en.employee_id
    where en.status in ('active', 'pending_review') and not e.active
      and coalesce(e.left_on, (e.updated_at at time zone 'Asia/Bangkok')::date)
          <= staff.bangkok_today() - s.retention_days_after_leaving
    for update of en
  loop
    update staff.face_enrollments set status = 'deleted', decided_at = now(),
           decision_reason = 'retention: ' || s.retention_days_after_leaving || ' days after leaving'
     where id = v_enr.id;
    v_n := staff.face_delete_templates(v_enr.id);
    v_tpl_left := v_tpl_left + v_n;
    v_closed_left := v_closed_left + 1;
    perform staff.face_log('retention_delete', v_enr.employee_id, v_enr.id,
      jsonb_build_object('reason', 'left_employment', 'templates_deleted', v_n));
  end loop;

  -- 2. Enrolments nobody reviewed in time.
  for v_enr in
    select en.id, en.employee_id from staff.face_enrollments en
    where en.status = 'pending_review' and en.created_at < now() - make_interval(days => s.pending_review_days)
    for update
  loop
    update staff.face_enrollments set status = 'rejected', decided_at = now(),
           decision_reason = 'retention: not reviewed within ' || s.pending_review_days || ' days'
     where id = v_enr.id;
    v_n := staff.face_delete_templates(v_enr.id);
    v_tpl_pend := v_tpl_pend + v_n;
    v_closed_pend := v_closed_pend + 1;
    perform staff.face_log('retention_delete', v_enr.employee_id, v_enr.id,
      jsonb_build_object('reason', 'review_expired', 'templates_deleted', v_n));
  end loop;

  -- 3. Safety sweep: any template whose enrolment is no longer active/pending or whose consent is withdrawn.
  with d as (
    delete from staff.face_templates t
    using staff.face_enrollments en
    where en.id = t.enrollment_id
      and (en.status not in ('active', 'pending_review')
           or exists (select 1 from staff.face_consents c where c.id = en.consent_id and c.withdrawn_at is not null))
    returning 1)
  select count(*) into v_tpl_orph from d;

  -- 4. Old identify attempts: delete unused ones; keep (scrubbed) the ones an attendance row or request points to.
  with d as (
    delete from staff.kiosk_match_attempts a
    where a.at < now() - make_interval(days => s.match_log_days)
      and not exists (select 1 from staff.attendance_logs l where l.match_attempt_id = a.id)
      and not exists (select 1 from staff.kiosk_manual_requests r where r.attempt_id = a.id)
    returning 1)
  select count(*) into v_att_del from d;
  with u as (
    update staff.kiosk_match_attempts a
       set top_candidates = null, quality = null
     where a.at < now() - make_interval(days => s.match_log_days)
       and (a.top_candidates is not null or a.quality is not null)
    returning 1)
  select count(*) into v_att_scr from u;

  insert into staff.face_purge_runs (ran_by, templates_deleted, enrollments_closed, attempts_deleted, attempts_scrubbed, details)
  values (coalesce(staff.current_employee_id()::text, 'cron'),
    v_tpl_left + v_tpl_pend + v_tpl_orph, v_closed_left + v_closed_pend, v_att_del, v_att_scr,
    jsonb_build_object(
      'left_employment', jsonb_build_object('enrollments', v_closed_left, 'templates', v_tpl_left),
      'review_expired', jsonb_build_object('enrollments', v_closed_pend, 'templates', v_tpl_pend),
      'orphan_templates', v_tpl_orph,
      'policy', jsonb_build_object('days_after_leaving', s.retention_days_after_leaving,
        'pending_review_days', s.pending_review_days, 'match_log_days', s.match_log_days)))
  returning * into v_run;
  return v_run;
end
$$;
revoke all on function staff.face_purge_expired() from public, anon;


-- List for the HR screen: no template data.
create function staff.face_enrollment_overview()
returns table (employee_id uuid, employee_code text, full_name text, enrollment_id uuid,
               status staff.face_enrollment_status, review_reason text, similar_to jsonb, sample_count integer,
               created_at timestamptz, created_by_code text, consent_active boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (staff.is_hr() or staff.face_can('enroll') or staff.face_can('review')) then
    raise exception 'no permission' using errcode = '42501';
  end if;
  return query
    select e.id, e.employee_code, e.full_name, en.id, en.status, en.review_reason, en.similar_to, en.sample_count,
           en.created_at, cb.employee_code,
           exists (select 1 from staff.face_consents c where c.employee_id = e.id and c.withdrawn_at is null)
    from staff.employees e
    left join lateral (
      select * from staff.face_enrollments x where x.employee_id = e.id
      order by (x.status in ('active', 'pending_review')) desc, x.created_at desc limit 1) en on true
    left join staff.employees cb on cb.id = en.created_by
    where e.active
    order by e.employee_code;
end
$$;

-- ---------------------------------------------------------------------------
-- Kiosk RPCs
-- ---------------------------------------------------------------------------
create function staff.kiosk_whoami() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_k staff.kiosk_devices;
  v_s staff.face_settings;
  v_site staff.work_sites;
  v_sup staff.employees;
begin
  select * into v_k from staff.kiosk_devices where id = staff.current_kiosk_id();
  if not found then
    return jsonb_build_object('is_kiosk', false, 'server_time', now());
  end if;
  select * into v_s from staff.face_settings limit 1;
  select * into v_site from staff.work_sites where id = v_k.site_id;
  select * into v_sup from staff.employees where id = v_k.supervisor_id and active;
  return jsonb_build_object('is_kiosk', true, 'kiosk_id', v_k.id, 'name', v_k.name,
    'site_name', v_site.name, 'enabled', v_s.enabled, 'model_id', v_s.model_id,
    'supervisor_name', coalesce(v_sup.nickname, v_sup.full_name),
    'embedding_dims', v_s.embedding_dims, 'require_liveness', v_s.require_liveness,
    'liveness_method', v_s.liveness_method,
    'server_time', now());
end
$$;

create function staff.kiosk_require() returns staff.kiosk_devices
language plpgsql stable security definer set search_path = '' as $$
declare
  v_k staff.kiosk_devices;
begin
  select * into v_k from staff.kiosk_devices where id = staff.current_kiosk_id();
  if not found then
    raise exception 'this login is not an active kiosk device' using errcode = '42501';
  end if;
  if not (select enabled from staff.face_settings limit 1) then
    raise exception 'face kiosk is turned off' using errcode = '55000';
  end if;
  if not exists (select 1 from staff.employees e where e.id = v_k.supervisor_id and e.active) then
    raise exception 'kiosk has no active supervisor; ask HR' using errcode = '55000';
  end if;
  return v_k;
end
$$;
revoke all on function staff.kiosk_require() from public, anon, authenticated;

-- One lock per employee for every path that writes a clock row (phone clock_in_out, kiosk_clock and the
-- approval of a kiosk fallback request). Taken BEFORE the 2-minute duplicate check, so two requests for the
-- same person run one after the other and the second one sees the first one's row. Released at commit.
create function staff.lock_employee_clock(p_employee_id uuid) returns void
language sql volatile security definer set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('staff.attendance_logs:' || p_employee_id::text, 0))
$$;
revoke all on function staff.lock_employee_clock(uuid) from public, anon, authenticated;

-- Identify the one person in front of the kiosk. Returns name + code only for a clear match,
-- together with a single-use match id that expires after match_ttl_seconds.
create function staff.kiosk_identify(
  p_kind       staff.clock_kind,
  p_model_id   text,
  p_face_count integer,
  p_embedding  jsonb,
  p_quality    jsonb default null,
  p_liveness   jsonb default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_k       staff.kiosk_devices;
  s         staff.face_settings;
  v_probe   real[];
  v_b_emp   uuid;
  v_b_score double precision;
  v_s_emp   uuid;
  v_s_score double precision;
  v_result  text;
  v_att     staff.kiosk_match_attempts;
  v_emp     staff.employees;
  v_top     jsonb;
  v_enr_id     uuid;
  v_consent_id uuid;
begin
  v_k := staff.kiosk_require();
  select * into s from staff.face_settings limit 1;

  if (select count(*) from staff.kiosk_match_attempts a
      where a.kiosk_id = v_k.id and a.at > now() - interval '1 minute') >= s.max_identify_per_minute then
    v_result := 'rate_limited';
  elsif p_model_id is distinct from s.model_id then
    v_result := 'model_mismatch';
  elsif coalesce(p_face_count, 0) = 0 then
    v_result := 'no_face';
  elsif p_face_count > 1 then
    v_result := 'multi_face';
  elsif coalesce((p_quality ->> 'passed')::boolean, false) is not true then
    v_result := 'low_quality';
  elsif s.require_liveness and (coalesce((p_liveness ->> 'passed')::boolean, false) is not true
        -- the device must have run the step the admin chose (head turn cannot be skipped by an old client)
        or (s.liveness_method = 'head_turn' and p_liveness ->> 'method' is distinct from 'head_turn_prompt')) then
    v_result := 'liveness_failed';
  end if;

  if v_result is null then
    v_probe := staff.face_unit_vector(p_embedding, s.embedding_dims);
    select sc.employee_id, sc.score into v_b_emp, v_b_score
    from staff.face_scores(v_probe) sc order by sc.score desc limit 1;
    if v_b_emp is null then
      v_result := 'no_templates';
    else
      select sc.employee_id, sc.score into v_s_emp, v_s_score
      from staff.face_scores(v_probe, v_b_emp) sc order by sc.score desc limit 1;
      v_top := jsonb_build_array(jsonb_build_object('employee_id', v_b_emp, 'score', round(v_b_score::numeric, 4)))
               || case when v_s_emp is not null then
                    jsonb_build_array(jsonb_build_object('employee_id', v_s_emp, 'score', round(v_s_score::numeric, 4)))
                  else '[]'::jsonb end;
      if v_b_score < s.min_similarity then
        v_result := 'no_match';
      elsif v_s_emp is not null and v_b_score - v_s_score < s.min_margin then
        -- Never pick the closest person when two are this close.
        v_result := 'ambiguous';
      else
        v_result := 'matched';
      end if;
    end if;
  end if;

  if v_result = 'matched' then
    select en.id, en.consent_id into v_enr_id, v_consent_id
    from staff.face_enrollments en where en.employee_id = v_b_emp and en.status = 'active';
  end if;

  insert into staff.kiosk_match_attempts (kiosk_id, kind, result, employee_id, enrollment_id, consent_id,
    best_score, second_score, margin, top_candidates, face_count, model_id, quality, liveness, supervisor_id, expires_at)
  values (v_k.id, p_kind, v_result,
    case when v_result = 'matched' then v_b_emp end, v_enr_id, v_consent_id,
    v_b_score, v_s_score,
    case when v_s_score is not null then v_b_score - v_s_score end,
    v_top, p_face_count, left(p_model_id, 60),
    -- The phone computed these; the server cannot check them. Stored as unverified device reports.
    jsonb_build_object('source', 'device', 'verified', false, 'reported', p_quality),
    jsonb_build_object('source', 'device', 'verified', false, 'reported', p_liveness),
    v_k.supervisor_id,
    case when v_result = 'matched' then now() + make_interval(secs => s.match_ttl_seconds) end)
  returning * into v_att;

  if v_result <> 'matched' then
    return jsonb_build_object('result', v_result, 'attempt_id', v_att.id);
  end if;
  select * into v_emp from staff.employees where id = v_b_emp;
  return jsonb_build_object('result', 'matched', 'attempt_id', v_att.id, 'kind', p_kind,
    'employee_code', v_emp.employee_code, 'full_name', v_emp.full_name, 'nickname', v_emp.nickname,
    'expires_at', v_att.expires_at);
end
$$;

-- "Not me" / timeout / cancel on the confirmation screen: the match can no longer be used.
create function staff.kiosk_cancel_match(p_attempt_id uuid, p_feedback text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_k staff.kiosk_devices;
begin
  v_k := staff.kiosk_require();
  if p_feedback not in ('not_me', 'timeout', 'cancelled') then
    raise exception 'invalid feedback' using errcode = '22023';
  end if;
  update staff.kiosk_match_attempts set user_feedback = p_feedback, used_at = coalesce(used_at, now())
   where id = p_attempt_id and kiosk_id = v_k.id and used_at is null;
end
$$;

-- Shared photo check: the kiosk's own fresh upload, never used before.
create function staff.kiosk_check_photo(p_path text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_path is null
     or (storage.foldername(p_path))[1] is distinct from auth.uid()::text
     or not exists (
       select 1 from storage.objects o
       where o.bucket_id = 'staff-selfies' and o.name = p_path
         and o.owner_id = auth.uid()::text
         and o.created_at > now() - interval '10 minutes')
  then
    raise exception 'photo not found; take the photo again' using errcode = '22023';
  end if;
  if exists (select 1 from staff.attendance_logs where selfie_path = p_path)
     or exists (select 1 from staff.kiosk_manual_requests where photo_path = p_path) then
    raise exception 'this photo was already used' using errcode = '22023';
  end if;
end
$$;
revoke all on function staff.kiosk_check_photo(text) from public, anon, authenticated;

-- Location of the kiosk against ITS work site, with the site's own radius and accuracy limits.
create function staff.kiosk_location_issue(p_site uuid, p_lat double precision, p_lng double precision,
                                           p_acc double precision, out issue text, out dist integer)
language plpgsql stable security definer set search_path = '' as $$
declare v_site staff.work_sites;
begin
  if p_lat is null or p_lng is null or p_acc is null or p_lat not between -90 and 90
     or p_lng not between -180 and 180 or p_acc < 0 then
    raise exception 'invalid location' using errcode = '22023';
  end if;
  select * into v_site from staff.work_sites where id = p_site;
  if not found or not v_site.active then
    issue := 'no_site';
    return;
  end if;
  dist := round(staff.distance_m(p_lat, p_lng, v_site.latitude, v_site.longitude))::integer;
  if p_acc > v_site.max_accuracy_m then
    issue := 'low_accuracy';
  elsif dist > v_site.radius_m then
    issue := 'outside_area';
  end if;
end
$$;
revoke all on function staff.kiosk_location_issue(uuid, double precision, double precision, double precision)
  from public, anon, authenticated;

-- Records the clock-in/out after the person confirmed their name. Server time. Same duplicate (2 min),
-- geofence and late rules as staff.clock_in_out. A retry with the same p_request_id returns the same row.
create function staff.kiosk_clock(
  p_attempt_id  uuid,
  p_kind        staff.clock_kind,
  p_request_id  uuid,
  p_latitude    double precision,
  p_longitude   double precision,
  p_accuracy_m  double precision,
  p_photo_path  text,
  p_device_time timestamptz default null,
  p_user_agent  text default null
) returns staff.attendance_logs
language plpgsql security definer set search_path = '' as $$
declare
  v_k      staff.kiosk_devices;
  v_att    staff.kiosk_match_attempts;
  v_emp    staff.employees;
  v_enr    staff.face_enrollments;
  v_con    staff.face_consents;
  v_loc    record;
  v_reason text;
  v_start  time(0);
  v_local  time(0);
  v_late   integer;
  v_row    staff.attendance_logs;
begin
  v_k := staff.kiosk_require();
  if p_request_id is null then
    raise exception 'request id is required' using errcode = '22023';
  end if;

  -- Idempotent retry (e.g. the network dropped after the server saved it).
  select * into v_row from staff.attendance_logs where kiosk_request_id = p_request_id;
  if found then
    if v_row.kiosk_id is distinct from v_k.id then
      raise exception 'request id belongs to another device' using errcode = '42501';
    end if;
    return v_row;
  end if;

  select * into v_att from staff.kiosk_match_attempts where id = p_attempt_id for update;
  if not found or v_att.kiosk_id <> v_k.id or v_att.result <> 'matched' then
    raise exception 'no valid match; scan again' using errcode = '22023';
  end if;
  if v_att.used_at is not null then
    raise exception 'this match was already used; scan again' using errcode = '22023';
  end if;
  if v_att.expires_at < now() then
    raise exception 'match expired; scan again' using errcode = '22023';
  end if;
  if v_att.kind <> p_kind then
    raise exception 'clock type changed after the scan; scan again' using errcode = '22023';
  end if;

  perform staff.kiosk_check_photo(p_photo_path);

  -- Same per-employee lock as the phone and fallback paths, before the duplicate check below.
  perform staff.lock_employee_clock(v_att.employee_id);

  -- Re-check the rights at save time, not only at scan time. FOR SHARE waits for a revoke / re-enrol /
  -- consent withdrawal that is in progress and then reads its result.
  select * into v_emp from staff.employees where id = v_att.employee_id and active for share;
  if not found then
    raise exception 'employee is no longer active' using errcode = '22023';
  end if;
  select * into v_enr from staff.face_enrollments where id = v_att.enrollment_id for share;
  if not found or v_enr.status <> 'active' or v_enr.employee_id <> v_emp.id
     or v_enr.consent_id is distinct from v_att.consent_id then
    raise exception 'face enrolment was revoked or replaced after the scan; scan again' using errcode = '22023';
  end if;
  select * into v_con from staff.face_consents where id = v_enr.consent_id for share;
  if not found or v_con.withdrawn_at is not null then
    raise exception 'face consent was revoked after the scan; scan again' using errcode = '22023';
  end if;

  select * into v_loc from staff.kiosk_location_issue(v_k.site_id, p_latitude, p_longitude, p_accuracy_m);
  v_reason := v_loc.issue;
  if v_reason is null and v_emp.work_site_id is not null and v_emp.work_site_id <> v_k.site_id then
    v_reason := 'wrong_site';
  end if;
  if v_reason is null and exists (
    select 1 from staff.attendance_logs a
    where a.employee_id = v_emp.id and a.kind = p_kind and a.status = 'accepted'
      and a.voided_at is null and a.recorded_at > now() - interval '2 minutes') then
    v_reason := 'duplicate';
  end if;

  select work_start_time into v_start from staff.settings limit 1;
  v_local := date_trunc('second', now() at time zone 'Asia/Bangkok')::time;
  if p_kind = 'in' and v_reason is null then
    v_late := greatest(0, extract(epoch from (v_local - v_start))::integer);
  end if;

  update staff.kiosk_match_attempts set used_at = now() where id = v_att.id;

  insert into staff.attendance_logs (
    employee_id, kind, status, reject_reason, work_date, device_time,
    latitude, longitude, accuracy_m, site_id, distance_m, selfie_path, user_agent,
    work_start_time, late_seconds,
    verify_method, kiosk_id, kiosk_request_id, match_attempt_id, face_model, face_score, face_margin, liveness)
  values (
    v_emp.id, p_kind,
    case when v_reason is null then 'accepted' else 'rejected' end::staff.clock_status,
    v_reason, staff.bangkok_today(), p_device_time,
    p_latitude, p_longitude, p_accuracy_m, v_k.site_id, v_loc.dist, p_photo_path, left(p_user_agent, 300),
    case when p_kind = 'in' then v_start end, v_late,
    'face_kiosk', v_k.id, p_request_id, v_att.id, v_att.model_id, v_att.best_score, v_att.margin, v_att.liveness)
  returning * into v_row;
  return v_row;
end
$$;

-- Fallback when the face is not recognised: the person types their code; HR decides later.
create function staff.kiosk_manual_request(
  p_kind          staff.clock_kind,
  p_employee_code text,
  p_request_id    uuid,
  p_latitude      double precision,
  p_longitude     double precision,
  p_accuracy_m    double precision,
  p_photo_path    text,
  p_attempt_id    uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_k   staff.kiosk_devices;
  v_emp staff.employees;
  v_loc record;
  v_req staff.kiosk_manual_requests;
begin
  v_k := staff.kiosk_require();
  if p_request_id is null then
    raise exception 'request id is required' using errcode = '22023';
  end if;
  select * into v_req from staff.kiosk_manual_requests where request_id = p_request_id;
  if found then
    if v_req.kiosk_id <> v_k.id then
      raise exception 'request id belongs to another device' using errcode = '42501';
    end if;
    return jsonb_build_object('request_id', v_req.request_id, 'requested_at', v_req.requested_at, 'status', v_req.status);
  end if;
  select * into v_emp from staff.employees where employee_code = trim(p_employee_code) and active;
  if not found then
    raise exception 'employee code not found' using errcode = '22023';
  end if;
  if (select count(*) from staff.kiosk_manual_requests r
      where r.kiosk_id = v_k.id and r.requested_at > now() - interval '1 minute') >= 10 then
    raise exception 'too many requests; ask HR' using errcode = '54000';
  end if;
  perform staff.kiosk_check_photo(p_photo_path);
  select * into v_loc from staff.kiosk_location_issue(v_k.site_id, p_latitude, p_longitude, p_accuracy_m);
  insert into staff.kiosk_manual_requests (request_id, kiosk_id, employee_id, kind, attempt_id, photo_path,
    latitude, longitude, accuracy_m, distance_m, location_issue)
  values (p_request_id, v_k.id, v_emp.id, p_kind,
    (select a.id from staff.kiosk_match_attempts a where a.id = p_attempt_id and a.kiosk_id = v_k.id),
    p_photo_path, p_latitude, p_longitude, p_accuracy_m, v_loc.dist, v_loc.issue)
  returning * into v_req;
  return jsonb_build_object('request_id', v_req.request_id, 'requested_at', v_req.requested_at, 'status', v_req.status);
end
$$;

-- HR / face reviewer decides a fallback request. Approval writes the attendance row with the REQUEST time.
create function staff.kiosk_manual_decide(p_id uuid, p_approve boolean, p_reason text)
returns staff.kiosk_manual_requests
language plpgsql security definer set search_path = '' as $$
declare
  v_req    staff.kiosk_manual_requests;
  v_start  time(0);
  v_local  time(0);
  v_late   integer;
  v_status staff.clock_status := 'accepted';
  v_reject text;
  v_log    staff.attendance_logs;
  v_emp    staff.employees;
  v_site   staff.work_sites;
  v_check  text;
begin
  if not (staff.is_hr() or staff.face_can('review')) then
    raise exception 'no permission to decide kiosk requests' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'a reason is required' using errcode = '22023';
  end if;
  select * into v_req from staff.kiosk_manual_requests where id = p_id for update;
  if not found or v_req.status <> 'pending' then
    raise exception 'request is not pending' using errcode = '22023';
  end if;
  if v_req.employee_id = staff.current_employee_id() then
    raise exception 'you cannot approve your own request' using errcode = '42501';
  end if;

  if p_approve then
    -- Same per-employee lock as the other clock paths: two approvals for one person cannot both pass.
    perform staff.lock_employee_clock(v_req.employee_id);

    -- Server checks before an approval may write a clock row (HR cannot override them):
    -- the employee is still active, and the kiosk's position at request time was inside its own site's area.
    select * into v_emp from staff.employees where id = v_req.employee_id for share;
    select s.* into v_site from staff.kiosk_devices k join staff.work_sites s on s.id = k.site_id where k.id = v_req.kiosk_id;
    if not coalesce(v_emp.active, false) then
      v_check := 'employee_inactive';
    elsif v_site.id is null or not v_site.active then
      v_check := 'no_site';
    elsif v_req.location_issue is not null then
      v_check := v_req.location_issue;
    elsif v_req.distance_m is null or v_req.distance_m > v_site.radius_m or v_req.accuracy_m > v_site.max_accuracy_m then
      v_check := 'outside_area';
    elsif v_emp.work_site_id is not null and v_emp.work_site_id <> v_site.id then
      v_check := 'wrong_site';
    end if;
    if v_check is not null then
      update staff.kiosk_manual_requests
         set status = 'rejected', check_failed = v_check, decided_at = now(),
             decided_by = staff.current_employee_id(), decision_reason = trim(p_reason)
       where id = p_id
      returning * into v_req;
      perform staff.face_log('manual_check_failed', v_req.employee_id, p_id,
        jsonb_build_object('check_failed', v_check, 'reviewer_reason', trim(p_reason)));
      return v_req;
    end if;

    if exists (
      select 1 from staff.attendance_logs a
      where a.employee_id = v_req.employee_id and a.kind = v_req.kind and a.status = 'accepted'
        and a.voided_at is null and a.recorded_at between v_req.requested_at - interval '2 minutes'
                                                      and v_req.requested_at + interval '2 minutes') then
      v_status := 'rejected';
      v_reject := 'duplicate';
    end if;
    select work_start_time into v_start from staff.settings limit 1;
    v_local := date_trunc('second', v_req.requested_at at time zone 'Asia/Bangkok')::time;
    if v_req.kind = 'in' and v_status = 'accepted' then
      v_late := greatest(0, extract(epoch from (v_local - v_start))::integer);
    end if;
    insert into staff.attendance_logs (
      employee_id, kind, status, reject_reason, recorded_at, work_date,
      latitude, longitude, accuracy_m, site_id, distance_m, selfie_path,
      work_start_time, late_seconds, verify_method, kiosk_id, manual_request_id, approved_by)
    values (
      v_req.employee_id, v_req.kind, v_status, v_reject, v_req.requested_at,
      (v_req.requested_at at time zone 'Asia/Bangkok')::date,
      v_req.latitude, v_req.longitude, v_req.accuracy_m,
      (select site_id from staff.kiosk_devices where id = v_req.kiosk_id), v_req.distance_m, v_req.photo_path,
      case when v_req.kind = 'in' then v_start end, v_late,
      'kiosk_manual', v_req.kiosk_id, v_req.id, staff.current_employee_id())
    returning * into v_log;
  end if;

  update staff.kiosk_manual_requests
     set status = case when p_approve then 'approved' else 'rejected' end,
         decided_at = now(), decided_by = staff.current_employee_id(), decision_reason = trim(p_reason),
         attendance_id = v_log.id
   where id = p_id
  returning * into v_req;
  perform staff.face_log(case when p_approve then 'manual_approved' else 'manual_rejected' end,
    v_req.employee_id, p_id, jsonb_build_object('reason', trim(p_reason), 'attendance_id', v_log.id));
  return v_req;
end
$$;

-- ---------------------------------------------------------------------------
-- Existing phone clock-in: same body as 20261210000200, plus the per-employee lock before the duplicate check.
-- Behaviour is otherwise unchanged (geofence, 2-minute duplicate, late seconds, selfie rules).
-- ---------------------------------------------------------------------------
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

  -- Per-employee lock (added with the kiosk prototype): the kiosk and the fallback approval take the same
  -- lock, so a phone clock and a kiosk clock for one person at the same moment cannot both be accepted.
  perform staff.lock_employee_clock(v_emp.id);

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
-- Evidence photos: kiosk uploads to its own folder in the existing bucket (same 20-day purge).
-- HR, and the employee whose clock row uses the photo, may view it.
-- ---------------------------------------------------------------------------
create policy qspd_staff_kiosk_photo_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'staff-selfies'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
    and (select staff.current_kiosk_id()) is not null
  );

create or replace function staff.can_view_selfie(p_object_name text) returns boolean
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
  -- Kiosk photos (new): never readable by the kiosk itself.
  if exists (select 1 from staff.kiosk_devices k where k.user_id = v_owner) then
    return staff.is_hr()
        or staff.face_can('review')
        or exists (select 1 from staff.attendance_logs a
                   where a.selfie_path = p_object_name and a.employee_id = staff.current_employee_id());
  end if;
  -- Unchanged from phase 1.
  if v_owner = auth.uid() then
    return staff.current_employee_id() is not null;
  end if;
  select id into v_emp from staff.employees where user_id = v_owner;
  return v_emp is not null and staff.can_view_employee(v_emp);
end
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function
  staff.face_can(text), staff.current_kiosk_id(), staff.guard_kiosk_employee_link(), staff.face_log(text, uuid, uuid, jsonb),
  staff.face_unit_vector(jsonb, integer), staff.face_vec(jsonb), staff.face_dot(real[], real[]),
  staff.kiosk_register(text, text, uuid, uuid), staff.kiosk_revoke(uuid, text), staff.face_set_operator(uuid, boolean, boolean),
  staff.face_record_consent(uuid, text, text, text), staff.face_enroll(uuid, text, jsonb),
  staff.face_review_enrollment(uuid, boolean, text), staff.face_revoke(uuid, text, boolean),
  staff.face_enrollment_overview(), staff.kiosk_whoami(),
  staff.kiosk_identify(staff.clock_kind, text, integer, jsonb, jsonb, jsonb),
  staff.kiosk_cancel_match(uuid, text),
  staff.kiosk_clock(uuid, staff.clock_kind, uuid, double precision, double precision, double precision, text, timestamptz, text),
  staff.kiosk_manual_request(staff.clock_kind, text, uuid, double precision, double precision, double precision, text, uuid),
  staff.kiosk_manual_decide(uuid, boolean, text),
  staff.kiosk_set_supervisor(uuid, uuid, text), staff.face_my_status(), staff.face_withdraw_my_consent(text)
from public, anon;
revoke all on function staff.face_log(text, uuid, uuid, jsonb), staff.guard_kiosk_employee_link() from authenticated;
grant execute on function
  staff.face_can(text), staff.current_kiosk_id(),
  staff.kiosk_register(text, text, uuid, uuid), staff.kiosk_revoke(uuid, text), staff.face_set_operator(uuid, boolean, boolean),
  staff.face_record_consent(uuid, text, text, text), staff.face_enroll(uuid, text, jsonb),
  staff.face_review_enrollment(uuid, boolean, text), staff.face_revoke(uuid, text, boolean),
  staff.face_enrollment_overview(), staff.kiosk_whoami(),
  staff.kiosk_identify(staff.clock_kind, text, integer, jsonb, jsonb, jsonb),
  staff.kiosk_cancel_match(uuid, text),
  staff.kiosk_clock(uuid, staff.clock_kind, uuid, double precision, double precision, double precision, text, timestamptz, text),
  staff.kiosk_manual_request(staff.clock_kind, text, uuid, double precision, double precision, double precision, text, uuid),
  staff.kiosk_manual_decide(uuid, boolean, text),
  staff.kiosk_set_supervisor(uuid, uuid, text),
  staff.face_my_status(), staff.face_withdraw_my_consent(text), staff.face_purge_expired()
to authenticated;

-- Daily face-data purge at 02:30 Bangkok (19:30 UTC). Pure SQL: templates live in the database, not in Storage.
-- Runs whether or not the feature is switched on.
select cron.schedule('qspd-staff-purge-face-data', '30 19 * * *', 'select staff.face_purge_expired()');
grant execute on all functions in schema staff to service_role;
