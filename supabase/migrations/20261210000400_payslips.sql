-- QSPD Staff, phase 3: payslips imported from Excel/CSV (pay is still calculated in Excel on the payroll PC).
-- No pay calculation and no automatic deductions here: amounts are stored exactly as imported,
-- after checking that the totals add up.
-- Access: only admin, or an employee explicitly granted can_payroll, sees pay. HR and supervisors do not.
-- Employees see only their own slips, and only after the period is published.
-- Payslips and their PDFs live in a separate private bucket "staff-payroll"; the selfie purge never touches it.
-- LPA s.115: wage documents must be kept at least 2 years, so nothing here deletes slips.

-- ---------------------------------------------------------------------------
-- Payroll permission
-- ---------------------------------------------------------------------------
alter table staff.employees add column can_payroll boolean not null default false;

create function staff.is_payroll() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select e.role = 'admin' or e.can_payroll
                   from staff.employees e where e.user_id = auth.uid() and e.active), false)
$$;

-- Only admin may grant or remove the payroll permission (extends the phase 1 guard).
create function staff.guard_payroll_flag() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    return new;
  end if;
  if (tg_op = 'INSERT' and new.can_payroll)
     or (tg_op = 'UPDATE' and new.can_payroll is distinct from old.can_payroll) then
    if staff.my_role() is distinct from 'admin' then
      raise exception 'only an admin may grant the payroll permission' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;
create trigger guard_payroll before insert or update on staff.employees
  for each row execute function staff.guard_payroll_flag();

alter table staff.settings add column company_name text not null default 'QSPD'
  check (length(trim(company_name)) between 1 and 200);
grant update (company_name) on staff.settings to authenticated;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table staff.pay_periods (
  id            uuid primary key default gen_random_uuid(),
  name          text not null unique check (length(trim(name)) > 0),
  period_type   text not null check (period_type in ('monthly', 'custom')),
  start_date    date not null,
  end_date      date not null,
  pay_date      date,
  status        text not null default 'draft' check (status in ('draft', 'published')),
  published_at  timestamptz,
  published_by  uuid references staff.employees (id),
  created_by    uuid references staff.employees (id) default staff.current_employee_id(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (end_date >= start_date),
  check (end_date - start_date <= 366),
  check (period_type <> 'monthly' or (start_date = date_trunc('month', start_date)::date
         and end_date = (date_trunc('month', start_date) + interval '1 month - 1 day')::date)),
  check ((status = 'published') = (published_at is not null))
);

create table staff.payslip_imports (
  id            uuid primary key default gen_random_uuid(),
  period_id     uuid not null references staff.pay_periods (id),
  file_name     text not null,
  file_sha256   text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  storage_path  text,                    -- original file in bucket staff-payroll
  row_count     integer not null,
  reason        text,                    -- required when changing a published period
  imported_by   uuid references staff.employees (id) default staff.current_employee_id(),
  imported_at   timestamptz not null default now()
);

create table staff.payslips (
  id               uuid primary key default gen_random_uuid(),
  period_id        uuid not null references staff.pay_periods (id),
  employee_id      uuid not null references staff.employees (id),
  import_id        uuid not null references staff.payslip_imports (id),
  revision         integer not null default 0 check (revision >= 0),
  -- optional units shown on the slip
  work_days        numeric(6, 2) check (work_days >= 0),
  ot_hours         numeric(7, 2) check (ot_hours >= 0),
  -- income
  base_pay         numeric(12, 2) not null default 0 check (base_pay >= 0),
  ot_pay           numeric(12, 2) not null default 0 check (ot_pay >= 0),
  allowance        numeric(12, 2) not null default 0 check (allowance >= 0),
  skill_pay        numeric(12, 2) not null default 0 check (skill_pay >= 0),
  extra_pay        numeric(12, 2) not null default 0 check (extra_pay >= 0),
  -- deductions
  social_security  numeric(12, 2) not null default 0 check (social_security >= 0),
  tax              numeric(12, 2) not null default 0 check (tax >= 0),
  loan             numeric(12, 2) not null default 0 check (loan >= 0),
  other_deduction  numeric(12, 2) not null default 0 check (other_deduction >= 0),
  other_deduction_note text,
  note             text,
  -- totals as imported; must add up
  total_income     numeric(12, 2) not null,
  total_deduction  numeric(12, 2) not null,
  net_pay          numeric(12, 2) not null check (net_pay >= 0),
  pdf_path         text,                 -- PDF of THIS revision in bucket staff-payroll
  updated_at       timestamptz not null default now(),
  unique (period_id, employee_id),
  check (total_income = base_pay + ot_pay + allowance + skill_pay + extra_pay),
  check (total_deduction = social_security + tax + loan + other_deduction),
  check (net_pay = total_income - total_deduction)
);
create index on staff.payslips (employee_id);

-- Append-only history of imports, replacements, PDFs and publishing.
create table staff.payslip_events (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  actor        uuid references staff.employees (id) default staff.current_employee_id(),
  period_id    uuid not null references staff.pay_periods (id),
  payslip_id   uuid references staff.payslips (id),
  employee_id  uuid references staff.employees (id),
  action       text not null check (action in ('create_period', 'import', 'replace', 'revise', 'pdf', 'publish')),
  note         text,
  old_data     jsonb,
  new_data     jsonb
);
create index on staff.payslip_events (period_id, at);

create trigger append_only before update or delete on staff.payslip_events
  for each row execute function staff.block_change();
create trigger no_delete before delete on staff.payslips
  for each row execute function staff.block_change();
create trigger no_delete before delete on staff.pay_periods
  for each row execute function staff.block_change();
create trigger append_only before update or delete on staff.payslip_imports
  for each row execute function staff.block_change();
create trigger touch before update on staff.pay_periods
  for each row execute function staff.touch_updated_at();
create trigger touch before update on staff.payslips
  for each row execute function staff.touch_updated_at();

-- Dates of a published period cannot change.
create function staff.guard_pay_period() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.status = 'published' and (new.start_date, new.end_date, new.period_type, new.name)
       is distinct from (old.start_date, old.end_date, old.period_type, old.name) then
    raise exception 'a published period cannot be renamed or re-dated' using errcode = '42501';
  end if;
  if old.status = 'published' and new.status <> 'published' then
    raise exception 'a published period cannot be unpublished' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger guard before update on staff.pay_periods
  for each row execute function staff.guard_pay_period();

create function staff.log_period_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into staff.payslip_events (period_id, action, new_data) values (new.id, 'create_period', to_jsonb(new));
  return new;
end
$$;
create trigger log_created after insert on staff.pay_periods
  for each row execute function staff.log_period_created();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table staff.pay_periods     enable row level security;
alter table staff.payslip_imports enable row level security;
alter table staff.payslips        enable row level security;
alter table staff.payslip_events  enable row level security;

create policy periods_payroll on staff.pay_periods for select to authenticated using (staff.is_payroll());
-- Helpers are SECURITY DEFINER so the two policies below do not recurse into each other.
create function staff.has_own_payslip(p_period_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from staff.payslips p
                 where p.period_id = p_period_id and p.employee_id = staff.current_employee_id())
$$;
create function staff.period_is_published(p_period_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from staff.pay_periods pp where pp.id = p_period_id and pp.status = 'published')
$$;
revoke all on function staff.has_own_payslip(uuid), staff.period_is_published(uuid) from public, anon;
grant execute on function staff.has_own_payslip(uuid), staff.period_is_published(uuid) to authenticated;

create policy periods_own on staff.pay_periods for select to authenticated
  using (status = 'published' and staff.has_own_payslip(id));
create policy periods_insert on staff.pay_periods for insert to authenticated
  with check (staff.is_payroll() and status = 'draft');
create policy periods_update on staff.pay_periods for update to authenticated
  using (staff.is_payroll() and status = 'draft') with check (staff.is_payroll() and status = 'draft');

create policy imports_payroll on staff.payslip_imports for select to authenticated using (staff.is_payroll());

create policy payslips_payroll on staff.payslips for select to authenticated using (staff.is_payroll());
create policy payslips_own on staff.payslips for select to authenticated
  using (employee_id = staff.current_employee_id() and staff.period_is_published(period_id));

create policy events_payroll on staff.payslip_events for select to authenticated using (staff.is_payroll());

grant select on staff.pay_periods, staff.payslip_imports, staff.payslips, staff.payslip_events to authenticated;
grant insert (name, period_type, start_date, end_date, pay_date) on staff.pay_periods to authenticated;
grant update (name, period_type, start_date, end_date, pay_date) on staff.pay_periods to authenticated;
grant all on staff.pay_periods, staff.payslip_imports, staff.payslips, staff.payslip_events to service_role;

-- ---------------------------------------------------------------------------
-- Import (dry run + commit in one function, all checks on the server)
-- p_rows: [{ "row": 2, "employee_code": "1001", "full_name": "...", "base_pay": "15000", ... }]
-- Returns { ok, errors: [{row, field, message}], warnings: [...], summary: {...} }.
-- With p_dry_run = false it writes only when there are no errors.
-- ---------------------------------------------------------------------------
create function staff.payslip_number(p jsonb, k text) returns numeric
language plpgsql immutable set search_path = '' as $$
declare
  v text := nullif(trim(replace(coalesce(p ->> k, ''), ',', '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^-?[0-9]+(\.[0-9]+)?$' then raise exception 'not_a_number'; end if;
  return v::numeric;
end
$$;

create function staff.import_payslips(
  p_period_id   uuid,
  p_rows        jsonb,
  p_file_name   text,
  p_file_sha256 text,
  p_storage_path text default null,
  p_reason      text default null,
  p_dry_run     boolean default true
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  money_fields  constant text[] := array['base_pay','ot_pay','allowance','skill_pay','extra_pay',
                                         'social_security','tax','loan','other_deduction',
                                         'total_income','total_deduction','net_pay'];
  income_fields constant text[] := array['base_pay','ot_pay','allowance','skill_pay','extra_pay'];
  deduct_fields constant text[] := array['social_security','tax','loan','other_deduction'];
  v_period   staff.pay_periods;
  v_errors   jsonb := '[]';
  v_warnings jsonb := '[]';
  v_row      jsonb;
  v_rownum   integer;
  v_code     text;
  v_emp      staff.employees;
  v_val      numeric;
  v_vals     jsonb;
  v_inc      numeric;
  v_ded      numeric;
  v_seen     text[] := '{}';
  v_clean    jsonb := '[]';
  v_import   uuid;
  v_old      staff.payslips;
  v_new      staff.payslips;
  v_f        text;
  v_sum_inc  numeric := 0;
  v_sum_ded  numeric := 0;
  v_sum_net  numeric := 0;
  v_replace  integer := 0;
  v_missing  integer;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may import payslips' using errcode = '42501';
  end if;
  select * into v_period from staff.pay_periods where id = p_period_id;
  if not found then
    raise exception 'pay period not found';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    return jsonb_build_object('ok', false, 'errors', jsonb_build_array(
      jsonb_build_object('row', null, 'field', null, 'message', 'ไฟล์ไม่มีข้อมูลสลิป')), 'warnings', '[]'::jsonb);
  end if;
  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'too many rows (max 2000)';
  end if;
  if v_period.status = 'published' and (p_reason is null or length(trim(p_reason)) < 5) then
    v_errors := v_errors || jsonb_build_object('row', null, 'field', 'reason',
      'message', 'งวดนี้เผยแพร่แล้ว การแก้ไขต้องระบุเหตุผลอย่างน้อย 5 ตัวอักษร');
  end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_rownum := coalesce((v_row ->> 'row')::integer, 0);
    v_code := nullif(trim(coalesce(v_row ->> 'employee_code', '')), '');
    if v_code is null then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'employee_code', 'message', 'ไม่มีรหัสพนักงาน');
      continue;
    end if;
    if v_code = any (v_seen) then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'employee_code',
        'message', format('รหัสพนักงาน %s ซ้ำในไฟล์', v_code));
      continue;
    end if;
    v_seen := v_seen || v_code;
    select * into v_emp from staff.employees where employee_code = v_code;
    if not found then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'employee_code',
        'message', format('ไม่พบรหัสพนักงาน %s ในทะเบียน', v_code));
      continue;
    end if;
    if not v_emp.active then
      v_warnings := v_warnings || jsonb_build_object('row', v_rownum, 'field', 'employee_code',
        'message', format('%s พ้นสภาพแล้ว (ยังนำเข้าได้)', v_code));
    end if;
    if nullif(trim(coalesce(v_row ->> 'full_name', '')), '') is not null
       and trim(v_row ->> 'full_name') <> v_emp.full_name then
      v_warnings := v_warnings || jsonb_build_object('row', v_rownum, 'field', 'full_name',
        'message', format('ชื่อในไฟล์ "%s" ไม่ตรงกับทะเบียน "%s"', trim(v_row ->> 'full_name'), v_emp.full_name));
    end if;

    v_vals := jsonb_build_object('employee_id', v_emp.id, 'row', v_rownum);
    foreach v_f in array money_fields || array['work_days', 'ot_hours'] loop
      begin
        v_val := staff.payslip_number(v_row, v_f);
      exception when others then
        v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', v_f, 'message', 'ไม่ใช่ตัวเลข');
        v_val := null;
        continue;
      end;
      if v_val is not null and v_val < 0 then
        v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', v_f, 'message', 'ติดลบไม่ได้');
      elsif v_val is not null and v_val <> round(v_val, 2) then
        v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', v_f, 'message', 'ทศนิยมเกิน 2 ตำแหน่ง');
      elsif v_val is not null and v_val >= 10000000 then
        v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', v_f, 'message', 'ยอดสูงผิดปกติ');
      end if;
      if v_f in ('total_income', 'total_deduction', 'net_pay') and v_val is null then
        v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', v_f, 'message', 'ต้องกรอกยอดรวม');
      end if;
      v_vals := v_vals || jsonb_build_object(v_f, v_val);
    end loop;

    select coalesce(sum((v_vals ->> f)::numeric), 0) into v_inc from unnest(income_fields) f;
    select coalesce(sum((v_vals ->> f)::numeric), 0) into v_ded from unnest(deduct_fields) f;
    if (v_vals ->> 'total_income') is not null and (v_vals ->> 'total_income')::numeric <> v_inc then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'total_income',
        'message', format('รวมรายได้ %s ไม่เท่ากับผลรวมรายการ %s', v_vals ->> 'total_income', v_inc));
    end if;
    if (v_vals ->> 'total_deduction') is not null and (v_vals ->> 'total_deduction')::numeric <> v_ded then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'total_deduction',
        'message', format('รวมรายการหัก %s ไม่เท่ากับผลรวมรายการ %s', v_vals ->> 'total_deduction', v_ded));
    end if;
    if (v_vals ->> 'net_pay') is not null and (v_vals ->> 'net_pay')::numeric <> v_inc - v_ded then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'net_pay',
        'message', format('รับสุทธิ %s ไม่เท่ากับ รายได้ − รายการหัก = %s', v_vals ->> 'net_pay', v_inc - v_ded));
    end if;
    if v_inc - v_ded < 0 then
      v_errors := v_errors || jsonb_build_object('row', v_rownum, 'field', 'net_pay', 'message', 'รับสุทธิติดลบ');
    end if;
    if coalesce((v_vals ->> 'other_deduction')::numeric, 0) > 0
       and nullif(trim(coalesce(v_row ->> 'other_deduction_note', '')), '') is null then
      v_warnings := v_warnings || jsonb_build_object('row', v_rownum, 'field', 'other_deduction_note',
        'message', 'มีรายการหักอื่นแต่ไม่ระบุว่าหักค่าอะไร');
    end if;
    if exists (select 1 from staff.payslips where period_id = p_period_id and employee_id = v_emp.id) then
      v_replace := v_replace + 1;
    end if;

    v_vals := v_vals || jsonb_build_object(
      'other_deduction_note', nullif(trim(coalesce(v_row ->> 'other_deduction_note', '')), ''),
      'note', nullif(trim(coalesce(v_row ->> 'note', '')), ''));
    v_clean := v_clean || v_vals;
    v_sum_inc := v_sum_inc + v_inc;
    v_sum_ded := v_sum_ded + v_ded;
    v_sum_net := v_sum_net + (v_inc - v_ded);
  end loop;

  select count(*) into v_missing from staff.employees e
  where e.active and not (e.employee_code = any (v_seen))
    and not exists (select 1 from staff.payslips p where p.period_id = p_period_id and p.employee_id = e.id);
  if v_missing > 0 then
    v_warnings := v_warnings || jsonb_build_object('row', null, 'field', null,
      'message', format('พนักงานที่ยังทำงานอยู่ %s คนไม่มีสลิปในงวดนี้', v_missing));
  end if;
  if v_replace > 0 then
    v_warnings := v_warnings || jsonb_build_object('row', null, 'field', null,
      'message', format('จะแทนที่สลิปเดิม %s คน%s', v_replace,
        case when v_period.status = 'published' then ' (บันทึกเป็นฉบับแก้ไข พนักงานจะเห็นฉบับใหม่)' else '' end));
  end if;
  if exists (select 1 from staff.payslip_imports where period_id = p_period_id and file_sha256 = lower(p_file_sha256)) then
    v_warnings := v_warnings || jsonb_build_object('row', null, 'field', null,
      'message', 'ไฟล์นี้เคยนำเข้างวดนี้แล้ว');
  end if;

  if jsonb_array_length(v_errors) > 0 or p_dry_run then
    return jsonb_build_object('ok', jsonb_array_length(v_errors) = 0, 'errors', v_errors, 'warnings', v_warnings,
      'summary', jsonb_build_object('rows', jsonb_array_length(v_clean), 'replace', v_replace,
        'total_income', v_sum_inc, 'total_deduction', v_sum_ded, 'net_pay', v_sum_net));
  end if;

  insert into staff.payslip_imports (period_id, file_name, file_sha256, storage_path, row_count, reason)
  values (p_period_id, left(p_file_name, 300), lower(p_file_sha256), p_storage_path,
          jsonb_array_length(v_clean), nullif(trim(p_reason), ''))
  returning id into v_import;

  for v_row in select * from jsonb_array_elements(v_clean) loop
    select * into v_old from staff.payslips
    where period_id = p_period_id and employee_id = (v_row ->> 'employee_id')::uuid;
    insert into staff.payslips as p (period_id, employee_id, import_id, revision, work_days, ot_hours,
      base_pay, ot_pay, allowance, skill_pay, extra_pay, social_security, tax, loan, other_deduction,
      other_deduction_note, note, total_income, total_deduction, net_pay, pdf_path)
    values (p_period_id, (v_row ->> 'employee_id')::uuid, v_import, 0,
      (v_row ->> 'work_days')::numeric, (v_row ->> 'ot_hours')::numeric,
      coalesce((v_row ->> 'base_pay')::numeric, 0), coalesce((v_row ->> 'ot_pay')::numeric, 0),
      coalesce((v_row ->> 'allowance')::numeric, 0), coalesce((v_row ->> 'skill_pay')::numeric, 0),
      coalesce((v_row ->> 'extra_pay')::numeric, 0), coalesce((v_row ->> 'social_security')::numeric, 0),
      coalesce((v_row ->> 'tax')::numeric, 0), coalesce((v_row ->> 'loan')::numeric, 0),
      coalesce((v_row ->> 'other_deduction')::numeric, 0),
      v_row ->> 'other_deduction_note', v_row ->> 'note',
      (v_row ->> 'total_income')::numeric, (v_row ->> 'total_deduction')::numeric, (v_row ->> 'net_pay')::numeric,
      null)
    on conflict (period_id, employee_id) do update set
      import_id = excluded.import_id,
      revision = case when v_period.status = 'published' then p.revision + 1 else p.revision end,
      work_days = excluded.work_days, ot_hours = excluded.ot_hours,
      base_pay = excluded.base_pay, ot_pay = excluded.ot_pay, allowance = excluded.allowance,
      skill_pay = excluded.skill_pay, extra_pay = excluded.extra_pay,
      social_security = excluded.social_security, tax = excluded.tax, loan = excluded.loan,
      other_deduction = excluded.other_deduction, other_deduction_note = excluded.other_deduction_note,
      note = excluded.note, total_income = excluded.total_income,
      total_deduction = excluded.total_deduction, net_pay = excluded.net_pay, pdf_path = null
    returning * into v_new;

    insert into staff.payslip_events (period_id, payslip_id, employee_id, action, note, old_data, new_data)
    values (p_period_id, v_new.id, v_new.employee_id,
      case when v_old.id is null then 'import' when v_period.status = 'published' then 'revise' else 'replace' end,
      nullif(trim(p_reason), ''),
      case when v_old.id is not null then to_jsonb(v_old) end, to_jsonb(v_new));
  end loop;

  return jsonb_build_object('ok', true, 'import_id', v_import, 'errors', '[]'::jsonb, 'warnings', v_warnings,
    'summary', jsonb_build_object('rows', jsonb_array_length(v_clean), 'replace', v_replace,
      'total_income', v_sum_inc, 'total_deduction', v_sum_ded, 'net_pay', v_sum_net));
end
$$;

-- Records the PDF uploaded for the CURRENT revision of a slip.
create function staff.set_payslip_pdf(p_payslip_id uuid, p_revision integer, p_path text)
returns staff.payslips
language plpgsql security definer set search_path = '' as $$
declare
  v staff.payslips;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may attach payslip PDFs' using errcode = '42501';
  end if;
  select * into v from staff.payslips where id = p_payslip_id for update;
  if not found then raise exception 'payslip not found'; end if;
  if v.revision <> p_revision then
    raise exception 'payslip changed (revision %), regenerate the PDF', v.revision using errcode = '40001';
  end if;
  if p_path is distinct from format('slips/%s/%s/r%s.pdf', v.period_id, v.employee_id, v.revision)
     or not exists (select 1 from storage.objects o where o.bucket_id = 'staff-payroll' and o.name = p_path) then
    raise exception 'PDF not found in storage' using errcode = '22023';
  end if;
  update staff.payslips set pdf_path = p_path where id = p_payslip_id returning * into v;
  insert into staff.payslip_events (period_id, payslip_id, employee_id, action, new_data)
  values (v.period_id, v.id, v.employee_id, 'pdf', jsonb_build_object('path', p_path, 'revision', v.revision));
  return v;
end
$$;

-- Publishes a whole period. Every slip must have the PDF of its current revision.
create function staff.publish_pay_period(p_period_id uuid) returns staff.pay_periods
language plpgsql security definer set search_path = '' as $$
declare
  v_period staff.pay_periods;
  v_count  integer;
  v_nopdf  integer;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may publish payslips' using errcode = '42501';
  end if;
  select * into v_period from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  select count(*), count(*) filter (where pdf_path is null) into v_count, v_nopdf
  from staff.payslips where period_id = p_period_id;
  if v_count = 0 then
    raise exception 'no payslips in this period' using errcode = '22023';
  end if;
  if v_nopdf > 0 then
    raise exception '% payslips have no PDF yet', v_nopdf using errcode = '22023';
  end if;
  if v_period.status = 'published' then
    -- Re-publishing after a revision: just log it.
    insert into staff.payslip_events (period_id, action, note) values (p_period_id, 'publish', 'republish after revision');
    return v_period;
  end if;
  update staff.pay_periods
     set status = 'published', published_at = now(), published_by = staff.current_employee_id()
   where id = p_period_id returning * into v_period;
  insert into staff.payslip_events (period_id, action, new_data)
  values (p_period_id, 'publish', jsonb_build_object('slips', v_count));
  return v_period;
end
$$;

revoke all on function staff.is_payroll(), staff.guard_payroll_flag(), staff.log_period_created(),
  staff.guard_pay_period(), staff.payslip_number(jsonb, text),
  staff.import_payslips(uuid, jsonb, text, text, text, text, boolean),
  staff.set_payslip_pdf(uuid, integer, text), staff.publish_pay_period(uuid) from public, anon;
grant execute on function staff.is_payroll(), staff.payslip_number(jsonb, text),
  staff.import_payslips(uuid, jsonb, text, text, text, text, boolean),
  staff.set_payslip_pdf(uuid, integer, text), staff.publish_pay_period(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Private bucket for imported files and slip PDFs (never purged)
--   imports/<period id>/<random>-<file name>
--   slips/<period id>/<employee id>/r<revision>.pdf
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('staff-payroll', 'staff-payroll', false, 5242880, array[
  'application/pdf', 'text/csv', 'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'])
on conflict (id) do nothing;

-- An employee may read only the PDF of the current revision of their own slip in a published period.
create function staff.can_read_payroll_object(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select staff.is_payroll() or exists (
    select 1 from staff.payslips p
    join staff.pay_periods pp on pp.id = p.period_id
    where p.pdf_path = p_name and pp.status = 'published'
      and p.employee_id = staff.current_employee_id())
$$;
revoke all on function staff.can_read_payroll_object(text) from public, anon;
grant execute on function staff.can_read_payroll_object(text) to authenticated;

create policy qspd_staff_payroll_read on storage.objects for select to authenticated
  using (bucket_id = 'staff-payroll' and staff.can_read_payroll_object(name));
create policy qspd_staff_payroll_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'staff-payroll' and staff.is_payroll());
-- Upsert of a PDF for the same revision (e.g. regenerate) needs update; no delete policy at all.
create policy qspd_staff_payroll_update on storage.objects for update to authenticated
  using (bucket_id = 'staff-payroll' and staff.is_payroll())
  with check (bucket_id = 'staff-payroll' and staff.is_payroll());
