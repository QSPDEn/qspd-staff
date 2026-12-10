-- QSPD Staff, phase 3 fix (PR #6 review). Corrective migration: 20261210000400 is NOT edited, so this
-- file is safe whether or not 0400 has already been applied somewhere.
--
-- 1. Payroll users read the employee list they need through staff.payroll_employees() (code, name,
--    department, active only). No new grant on staff.employees or attendance; no edit rights.
-- 2. Drafts are separate from published slips. Importing (also a revision of a published period) writes
--    only staff.payslip_drafts. Employees keep seeing staff.payslips (the published version) until
--    publish_pay_period() swaps data and PDF for the whole period in one transaction.
-- 3. Every draft has version_id + content_hash. Any content change creates a new version and detaches
--    the PDF. A PDF is attached only for the exact current version (checked on the server), its path
--    carries the version id, publish refuses drafts without the PDF of their current version (and,
--    optionally, if the set of versions differs from what the caller rendered), and the bucket no
--    longer allows overwriting any object.
--    Concurrency: import and publish lock the period row (FOR UPDATE); attaching a PDF locks the
--    period (FOR SHARE) and then the draft row, so import / PDF / publish from several tabs serialise.

-- ---------------------------------------------------------------------------
-- 1. Payroll-only employee directory (minimal columns)
-- ---------------------------------------------------------------------------
create function staff.payroll_employees()
returns table (id uuid, employee_code text, full_name text, department text, active boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may list employees for payslips' using errcode = '42501';
  end if;
  return query
    select e.id, e.employee_code, e.full_name, e.department, e.active
    from staff.employees e order by e.employee_code;
end
$$;
revoke all on function staff.payroll_employees() from public, anon;
grant execute on function staff.payroll_employees() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Content hash of a slip (same function for drafts and published slips)
-- ---------------------------------------------------------------------------
create function staff.payslip_content_hash(p jsonb) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_object(
    'period_id', p -> 'period_id', 'employee_id', p -> 'employee_id',
    'work_days', p -> 'work_days', 'ot_hours', p -> 'ot_hours',
    'base_pay', p -> 'base_pay', 'ot_pay', p -> 'ot_pay', 'allowance', p -> 'allowance',
    'skill_pay', p -> 'skill_pay', 'extra_pay', p -> 'extra_pay',
    'social_security', p -> 'social_security', 'tax', p -> 'tax', 'loan', p -> 'loan',
    'other_deduction', p -> 'other_deduction', 'other_deduction_note', p -> 'other_deduction_note',
    'note', p -> 'note', 'total_income', p -> 'total_income',
    'total_deduction', p -> 'total_deduction', 'net_pay', p -> 'net_pay')::text, 'UTF8')), 'hex')
$$;

-- ---------------------------------------------------------------------------
-- 2. Drafts
-- ---------------------------------------------------------------------------
create table staff.payslip_drafts (
  id               uuid primary key default gen_random_uuid(),
  period_id        uuid not null references staff.pay_periods (id),
  employee_id      uuid not null references staff.employees (id),
  import_id        uuid not null references staff.payslip_imports (id),
  version_id       uuid not null default gen_random_uuid(),
  content_hash     text not null default '',
  work_days        numeric(6, 2) check (work_days >= 0),
  ot_hours         numeric(7, 2) check (ot_hours >= 0),
  base_pay         numeric(12, 2) not null default 0 check (base_pay >= 0),
  ot_pay           numeric(12, 2) not null default 0 check (ot_pay >= 0),
  allowance        numeric(12, 2) not null default 0 check (allowance >= 0),
  skill_pay        numeric(12, 2) not null default 0 check (skill_pay >= 0),
  extra_pay        numeric(12, 2) not null default 0 check (extra_pay >= 0),
  social_security  numeric(12, 2) not null default 0 check (social_security >= 0),
  tax              numeric(12, 2) not null default 0 check (tax >= 0),
  loan             numeric(12, 2) not null default 0 check (loan >= 0),
  other_deduction  numeric(12, 2) not null default 0 check (other_deduction >= 0),
  other_deduction_note text,
  note             text,
  total_income     numeric(12, 2) not null,
  total_deduction  numeric(12, 2) not null,
  net_pay          numeric(12, 2) not null check (net_pay >= 0),
  pdf_path         text,                  -- PDF of THIS version_id, never of an older one
  reason           text,                  -- why a published slip is being revised
  created_by       uuid references staff.employees (id) default staff.current_employee_id(),
  updated_by       uuid references staff.employees (id) default staff.current_employee_id(),
  updated_at       timestamptz not null default now(),
  unique (period_id, employee_id),
  unique (version_id),
  check (total_income = base_pay + ot_pay + allowance + skill_pay + extra_pay),
  check (total_deduction = social_security + tax + loan + other_deduction),
  check (net_pay = total_income - total_deduction),
  check (pdf_path is null or pdf_path like 'slips/' || period_id || '/' || employee_id || '/' || version_id || '-%.pdf')
);
create index on staff.payslip_drafts (period_id);

-- New content => new version, PDF detached. Same content => version and PDF kept.
create function staff.draft_versioning() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.content_hash := staff.payslip_content_hash(to_jsonb(new));
  new.updated_at := now();
  new.updated_by := staff.current_employee_id();
  if tg_op = 'INSERT' then
    new.version_id := gen_random_uuid();
    new.pdf_path := null;
  elsif new.content_hash is distinct from old.content_hash then
    new.version_id := gen_random_uuid();
    new.pdf_path := null;
  else
    new.version_id := old.version_id;  -- version ids are never set by callers
  end if;
  return new;
end
$$;
create trigger versioning before insert or update on staff.payslip_drafts
  for each row execute function staff.draft_versioning();

alter table staff.payslip_drafts enable row level security;
create policy drafts_payroll on staff.payslip_drafts for select to authenticated using (staff.is_payroll());
grant select on staff.payslip_drafts to authenticated;
grant all on staff.payslip_drafts to service_role;

-- Published slips carry the version they were published from.
alter table staff.payslips add column version_id uuid, add column content_hash text,
  add column published_at timestamptz, add column published_by uuid references staff.employees (id);

-- History: new actions.
alter table staff.payslip_events drop constraint payslip_events_action_check;
alter table staff.payslip_events add constraint payslip_events_action_check check (action in (
  'create_period', 'import', 'replace', 'revise', 'pdf', 'publish',
  'draft', 'draft_pdf', 'discard', 'publish_slip', 'migrate'));
alter table staff.payslip_events add column version_id uuid;

-- ---------------------------------------------------------------------------
-- Data migration for databases where 0400 already ran (no-op on a fresh database)
-- ---------------------------------------------------------------------------
-- a) Slips of periods never published become drafts (they need a PDF of their new version).
insert into staff.payslip_drafts (period_id, employee_id, import_id, work_days, ot_hours, base_pay, ot_pay,
  allowance, skill_pay, extra_pay, social_security, tax, loan, other_deduction, other_deduction_note, note,
  total_income, total_deduction, net_pay)
select p.period_id, p.employee_id, p.import_id, p.work_days, p.ot_hours, p.base_pay, p.ot_pay, p.allowance,
  p.skill_pay, p.extra_pay, p.social_security, p.tax, p.loan, p.other_deduction, p.other_deduction_note, p.note,
  p.total_income, p.total_deduction, p.net_pay
from staff.payslips p join staff.pay_periods pp on pp.id = p.period_id
where pp.status = 'draft';

-- b) Revisions imported into a published period but not yet given a PDF were already visible to the
--    employee under 0400. Move the revision to a draft and restore the last published content.
do $$
declare
  r   record;
  old jsonb;
begin
  for r in select p.* from staff.payslips p join staff.pay_periods pp on pp.id = p.period_id
           where pp.status = 'published' and p.pdf_path is null loop
    select e.old_data into old from staff.payslip_events e
    where e.payslip_id = r.id and e.action = 'revise' and e.old_data ->> 'pdf_path' is not null
    order by e.at desc, e.id desc limit 1;
    if old is null then
      continue;  -- nothing published to restore; leave as is (publishing needs a PDF anyway)
    end if;
    insert into staff.payslip_drafts (period_id, employee_id, import_id, work_days, ot_hours, base_pay, ot_pay,
      allowance, skill_pay, extra_pay, social_security, tax, loan, other_deduction, other_deduction_note, note,
      total_income, total_deduction, net_pay, reason)
    values (r.period_id, r.employee_id, r.import_id, r.work_days, r.ot_hours, r.base_pay, r.ot_pay, r.allowance,
      r.skill_pay, r.extra_pay, r.social_security, r.tax, r.loan, r.other_deduction, r.other_deduction_note,
      r.note, r.total_income, r.total_deduction, r.net_pay, 'ย้ายฉบับแก้ไขที่ยังไม่มี PDF กลับเป็นฉบับร่าง');
    update staff.payslips set
      import_id = (old ->> 'import_id')::uuid, revision = (old ->> 'revision')::integer,
      work_days = (old ->> 'work_days')::numeric, ot_hours = (old ->> 'ot_hours')::numeric,
      base_pay = (old ->> 'base_pay')::numeric, ot_pay = (old ->> 'ot_pay')::numeric,
      allowance = (old ->> 'allowance')::numeric, skill_pay = (old ->> 'skill_pay')::numeric,
      extra_pay = (old ->> 'extra_pay')::numeric, social_security = (old ->> 'social_security')::numeric,
      tax = (old ->> 'tax')::numeric, loan = (old ->> 'loan')::numeric,
      other_deduction = (old ->> 'other_deduction')::numeric,
      other_deduction_note = old ->> 'other_deduction_note', note = old ->> 'note',
      total_income = (old ->> 'total_income')::numeric, total_deduction = (old ->> 'total_deduction')::numeric,
      net_pay = (old ->> 'net_pay')::numeric, pdf_path = old ->> 'pdf_path'
    where id = r.id;
    insert into staff.payslip_events (period_id, payslip_id, employee_id, action, note, old_data, new_data)
    values (r.period_id, r.id, r.employee_id, 'migrate',
      'คืนฉบับที่เผยแพร่ล่าสุด ฉบับแก้ไขย้ายไปเป็นฉบับร่าง', to_jsonb(r), old);
  end loop;
end
$$;

update staff.payslips set version_id = gen_random_uuid() where version_id is null;
update staff.payslips set content_hash = staff.payslip_content_hash(to_jsonb(payslips)) where content_hash is null;
alter table staff.payslips alter column version_id set not null, alter column content_hash set not null;
alter table staff.payslips add constraint payslips_version_unique unique (version_id);

-- ---------------------------------------------------------------------------
-- Import: writes drafts only
-- ---------------------------------------------------------------------------
drop function staff.import_payslips(uuid, jsonb, text, text, text, text, boolean);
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
  v_pub      staff.payslips;
  v_old      staff.payslip_drafts;
  v_new      staff.payslip_drafts;
  v_hash     text;
  v_f        text;
  v_sum_inc  numeric := 0;
  v_sum_ded  numeric := 0;
  v_sum_net  numeric := 0;
  v_replace  integer := 0;
  v_same     integer := 0;
  v_changed  integer := 0;
  v_missing  integer;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may import payslips' using errcode = '42501';
  end if;
  -- Lock the period: imports and publishing of the same period never interleave.
  select * into v_period from staff.pay_periods where id = p_period_id
    for update;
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
    if exists (select 1 from staff.payslips where period_id = p_period_id and employee_id = v_emp.id)
       or exists (select 1 from staff.payslip_drafts where period_id = p_period_id and employee_id = v_emp.id) then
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
    and not exists (select 1 from staff.payslips p where p.period_id = p_period_id and p.employee_id = e.id)
    and not exists (select 1 from staff.payslip_drafts d where d.period_id = p_period_id and d.employee_id = e.id);
  if v_missing > 0 then
    v_warnings := v_warnings || jsonb_build_object('row', null, 'field', null,
      'message', format('พนักงานที่ยังทำงานอยู่ %s คนไม่มีสลิปในงวดนี้', v_missing));
  end if;
  if v_replace > 0 then
    v_warnings := v_warnings || jsonb_build_object('row', null, 'field', null,
      'message', format('จะแทนที่สลิปเดิม %s คน%s', v_replace,
        case when v_period.status = 'published'
             then ' (บันทึกเป็นฉบับร่างแก้ไข พนักงานยังเห็นฉบับเดิมจนกว่าจะกดเผยแพร่)' else '' end));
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
    v_old := null;
    v_pub := null;
    select * into v_pub from staff.payslips
    where period_id = p_period_id and employee_id = (v_row ->> 'employee_id')::uuid;
    select * into v_old from staff.payslip_drafts
    where period_id = p_period_id and employee_id = (v_row ->> 'employee_id')::uuid for update;

    -- Identical to what is already published: no draft needed (drop a stale one if any).
    v_hash := staff.payslip_content_hash(v_row || jsonb_build_object('period_id', p_period_id)
      || jsonb_build_object(
        'work_days', (v_row ->> 'work_days')::numeric(6,2), 'ot_hours', (v_row ->> 'ot_hours')::numeric(7,2),
        'base_pay', coalesce((v_row ->> 'base_pay')::numeric, 0)::numeric(12,2),
        'ot_pay', coalesce((v_row ->> 'ot_pay')::numeric, 0)::numeric(12,2),
        'allowance', coalesce((v_row ->> 'allowance')::numeric, 0)::numeric(12,2),
        'skill_pay', coalesce((v_row ->> 'skill_pay')::numeric, 0)::numeric(12,2),
        'extra_pay', coalesce((v_row ->> 'extra_pay')::numeric, 0)::numeric(12,2),
        'social_security', coalesce((v_row ->> 'social_security')::numeric, 0)::numeric(12,2),
        'tax', coalesce((v_row ->> 'tax')::numeric, 0)::numeric(12,2),
        'loan', coalesce((v_row ->> 'loan')::numeric, 0)::numeric(12,2),
        'other_deduction', coalesce((v_row ->> 'other_deduction')::numeric, 0)::numeric(12,2),
        'total_income', (v_row ->> 'total_income')::numeric(12,2),
        'total_deduction', (v_row ->> 'total_deduction')::numeric(12,2),
        'net_pay', (v_row ->> 'net_pay')::numeric(12,2)));
    if v_pub.id is not null and v_pub.content_hash = v_hash then
      v_same := v_same + 1;
      if v_old.id is not null then
        delete from staff.payslip_drafts where id = v_old.id;
        insert into staff.payslip_events (period_id, employee_id, action, note, old_data, version_id)
        values (p_period_id, v_old.employee_id, 'discard', 'นำเข้าข้อมูลเหมือนฉบับที่เผยแพร่แล้ว', to_jsonb(v_old),
                v_old.version_id);
      end if;
      continue;
    end if;

    insert into staff.payslip_drafts as d (period_id, employee_id, import_id, work_days, ot_hours,
      base_pay, ot_pay, allowance, skill_pay, extra_pay, social_security, tax, loan, other_deduction,
      other_deduction_note, note, total_income, total_deduction, net_pay, reason)
    values (p_period_id, (v_row ->> 'employee_id')::uuid, v_import,
      (v_row ->> 'work_days')::numeric, (v_row ->> 'ot_hours')::numeric,
      coalesce((v_row ->> 'base_pay')::numeric, 0), coalesce((v_row ->> 'ot_pay')::numeric, 0),
      coalesce((v_row ->> 'allowance')::numeric, 0), coalesce((v_row ->> 'skill_pay')::numeric, 0),
      coalesce((v_row ->> 'extra_pay')::numeric, 0), coalesce((v_row ->> 'social_security')::numeric, 0),
      coalesce((v_row ->> 'tax')::numeric, 0), coalesce((v_row ->> 'loan')::numeric, 0),
      coalesce((v_row ->> 'other_deduction')::numeric, 0),
      v_row ->> 'other_deduction_note', v_row ->> 'note',
      (v_row ->> 'total_income')::numeric, (v_row ->> 'total_deduction')::numeric, (v_row ->> 'net_pay')::numeric,
      nullif(trim(p_reason), ''))
    on conflict (period_id, employee_id) do update set
      import_id = excluded.import_id,
      work_days = excluded.work_days, ot_hours = excluded.ot_hours,
      base_pay = excluded.base_pay, ot_pay = excluded.ot_pay, allowance = excluded.allowance,
      skill_pay = excluded.skill_pay, extra_pay = excluded.extra_pay,
      social_security = excluded.social_security, tax = excluded.tax, loan = excluded.loan,
      other_deduction = excluded.other_deduction, other_deduction_note = excluded.other_deduction_note,
      note = excluded.note, total_income = excluded.total_income,
      total_deduction = excluded.total_deduction, net_pay = excluded.net_pay, reason = excluded.reason
    returning * into v_new;

    if v_old.id is null or v_old.version_id <> v_new.version_id then
      v_changed := v_changed + 1;
      insert into staff.payslip_events (period_id, payslip_id, employee_id, action, note, old_data, new_data, version_id)
      values (p_period_id, v_pub.id, v_new.employee_id, 'draft', nullif(trim(p_reason), ''),
        coalesce(to_jsonb(v_old), to_jsonb(v_pub)), to_jsonb(v_new), v_new.version_id);
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'import_id', v_import, 'errors', '[]'::jsonb, 'warnings', v_warnings,
    'summary', jsonb_build_object('rows', jsonb_array_length(v_clean), 'replace', v_replace,
      'changed', v_changed, 'same_as_published', v_same,
      'total_income', v_sum_inc, 'total_deduction', v_sum_ded, 'net_pay', v_sum_net));
end
$$;

-- ---------------------------------------------------------------------------
-- Attach the PDF of the CURRENT draft version
--   path: slips/<period>/<employee>/<version_id>-<random>.pdf (uploaded first, never overwritten)
-- ---------------------------------------------------------------------------
drop function staff.set_payslip_pdf(uuid, integer, text);

create function staff.attach_draft_pdf(p_draft_id uuid, p_version_id uuid, p_content_hash text, p_path text)
returns staff.payslip_drafts
language plpgsql security definer set search_path = '' as $$
declare
  v_period uuid;
  v staff.payslip_drafts;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may attach payslip PDFs' using errcode = '42501';
  end if;
  select period_id into v_period from staff.payslip_drafts where id = p_draft_id;
  if not found then
    raise exception 'ฉบับร่างนี้ไม่มีแล้ว (อาจเผยแพร่หรือยกเลิกไปแล้ว)' using errcode = '40001';
  end if;
  perform 1 from staff.pay_periods where id = v_period for share;  -- waits for import/publish
  select * into v from staff.payslip_drafts where id = p_draft_id for update;
  if not found then
    raise exception 'ฉบับร่างนี้ไม่มีแล้ว (อาจเผยแพร่หรือยกเลิกไปแล้ว)' using errcode = '40001';
  end if;
  if v.version_id <> p_version_id or v.content_hash <> coalesce(p_content_hash, '') then
    raise exception 'ข้อมูลสลิปเปลี่ยนแล้ว PDF นี้เป็นของเวอร์ชันเก่า ต้องสร้าง PDF ใหม่' using errcode = '40001';
  end if;
  if p_path is null
     or p_path !~ ('^slips/' || v.period_id || '/' || v.employee_id || '/' || v.version_id || '-[A-Za-z0-9_-]{6,64}\.pdf$') then
    raise exception 'PDF path does not belong to this version' using errcode = '22023';
  end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = 'staff-payroll' and o.name = p_path) then
    raise exception 'PDF not found in storage' using errcode = '22023';
  end if;
  update staff.payslip_drafts set pdf_path = p_path where id = p_draft_id returning * into v;
  insert into staff.payslip_events (period_id, employee_id, action, new_data, version_id)
  values (v.period_id, v.employee_id, 'draft_pdf',
          jsonb_build_object('path', p_path, 'content_hash', v.content_hash), v.version_id);
  return v;
end
$$;

-- ---------------------------------------------------------------------------
-- Publish: swap every draft of the period (data + PDF) in one transaction
--   p_expected_versions: the version ids the caller rendered; if given, must match exactly.
-- ---------------------------------------------------------------------------
drop function staff.publish_pay_period(uuid);

create function staff.publish_pay_period(p_period_id uuid, p_expected_versions uuid[] default null)
returns staff.pay_periods
language plpgsql security definer set search_path = '' as $$
declare
  v_period  staff.pay_periods;
  v_first   boolean;
  v_count   integer;
  v_nopdf   integer;
  v_current uuid[];
  d         staff.payslip_drafts;
  v_old     staff.payslips;
  v_new     staff.payslips;
  v_me      uuid := staff.current_employee_id();
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may publish payslips' using errcode = '42501';
  end if;
  select * into v_period from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  v_first := v_period.status = 'draft';

  perform 1 from staff.payslip_drafts where period_id = p_period_id for update;
  select count(*), count(*) filter (where pdf_path is null), coalesce(array_agg(version_id order by version_id), '{}')
    into v_count, v_nopdf, v_current
  from staff.payslip_drafts where period_id = p_period_id;
  if v_count = 0 then
    raise exception 'ไม่มีฉบับร่างที่รอเผยแพร่ในงวดนี้' using errcode = '22023';
  end if;
  if v_nopdf > 0 then
    raise exception 'ฉบับร่าง % คนยังไม่มี PDF ของเวอร์ชันปัจจุบัน', v_nopdf using errcode = '22023';
  end if;
  if exists (select 1 from staff.payslip_drafts dd where dd.period_id = p_period_id
             and (dd.pdf_path not like 'slips/' || dd.period_id || '/' || dd.employee_id || '/' || dd.version_id || '-%.pdf'
                  or not exists (select 1 from storage.objects o
                                 where o.bucket_id = 'staff-payroll' and o.name = dd.pdf_path))) then
    raise exception 'PDF ของฉบับร่างไม่ตรงกับเวอร์ชันหรือไม่พบไฟล์' using errcode = '22023';
  end if;
  if p_expected_versions is not null
     and v_current is distinct from (select coalesce(array_agg(x order by x), '{}') from unnest(p_expected_versions) x) then
    raise exception 'ข้อมูลฉบับร่างเปลี่ยนระหว่างเตรียมเผยแพร่ (อาจนำเข้าจากอีกแท็บ) กรุณาตรวจตัวอย่างใหม่'
      using errcode = '40001';
  end if;

  for d in select * from staff.payslip_drafts where period_id = p_period_id order by employee_id loop
    v_old := null;
    select * into v_old from staff.payslips where period_id = d.period_id and employee_id = d.employee_id for update;
    insert into staff.payslips as p (period_id, employee_id, import_id, revision, work_days, ot_hours,
      base_pay, ot_pay, allowance, skill_pay, extra_pay, social_security, tax, loan, other_deduction,
      other_deduction_note, note, total_income, total_deduction, net_pay, pdf_path, version_id, content_hash,
      published_at, published_by)
    values (d.period_id, d.employee_id, d.import_id, 0, d.work_days, d.ot_hours, d.base_pay, d.ot_pay,
      d.allowance, d.skill_pay, d.extra_pay, d.social_security, d.tax, d.loan, d.other_deduction,
      d.other_deduction_note, d.note, d.total_income, d.total_deduction, d.net_pay, d.pdf_path, d.version_id,
      d.content_hash, now(), v_me)
    on conflict (period_id, employee_id) do update set
      import_id = excluded.import_id,
      -- Revisions count only after the slip was first shown to the employee.
      revision = case when v_first then p.revision else p.revision + 1 end,
      work_days = excluded.work_days, ot_hours = excluded.ot_hours,
      base_pay = excluded.base_pay, ot_pay = excluded.ot_pay, allowance = excluded.allowance,
      skill_pay = excluded.skill_pay, extra_pay = excluded.extra_pay,
      social_security = excluded.social_security, tax = excluded.tax, loan = excluded.loan,
      other_deduction = excluded.other_deduction, other_deduction_note = excluded.other_deduction_note,
      note = excluded.note, total_income = excluded.total_income,
      total_deduction = excluded.total_deduction, net_pay = excluded.net_pay,
      pdf_path = excluded.pdf_path, version_id = excluded.version_id, content_hash = excluded.content_hash,
      published_at = excluded.published_at, published_by = excluded.published_by
    returning * into v_new;
    insert into staff.payslip_events (period_id, payslip_id, employee_id, action, note, old_data, new_data, version_id)
    values (p_period_id, v_new.id, v_new.employee_id, 'publish_slip',
      case when v_old.id is not null and not v_first then coalesce(d.reason, 'ฉบับแก้ไข') end,
      to_jsonb(v_old), to_jsonb(v_new), v_new.version_id);
  end loop;
  delete from staff.payslip_drafts where period_id = p_period_id;

  if v_first then
    update staff.pay_periods
       set status = 'published', published_at = now(), published_by = v_me
     where id = p_period_id returning * into v_period;
  else
    update staff.pay_periods set updated_at = now() where id = p_period_id returning * into v_period;
  end if;
  insert into staff.payslip_events (period_id, action, note, new_data)
  values (p_period_id, 'publish', case when v_first then null else 'เผยแพร่ฉบับแก้ไข' end,
          jsonb_build_object('slips', v_count));
  return v_period;
end
$$;

-- Throw away drafts (all of a period, or some employees). The published version stays.
create function staff.discard_payslip_drafts(p_period_id uuid, p_employee_ids uuid[] default null,
                                             p_note text default null)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  d staff.payslip_drafts;
  n integer := 0;
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may discard drafts' using errcode = '42501';
  end if;
  perform 1 from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  for d in delete from staff.payslip_drafts
           where period_id = p_period_id and (p_employee_ids is null or employee_id = any (p_employee_ids))
           returning * loop
    n := n + 1;
    insert into staff.payslip_events (period_id, employee_id, action, note, old_data, version_id)
    values (p_period_id, d.employee_id, 'discard', nullif(trim(p_note), ''), to_jsonb(d), d.version_id);
  end loop;
  return n;
end
$$;

revoke all on function staff.payslip_content_hash(jsonb), staff.draft_versioning(),
  staff.import_payslips(uuid, jsonb, text, text, text, text, boolean),
  staff.attach_draft_pdf(uuid, uuid, text, text), staff.publish_pay_period(uuid, uuid[]),
  staff.discard_payslip_drafts(uuid, uuid[], text) from public, anon;
grant execute on function staff.import_payslips(uuid, jsonb, text, text, text, text, boolean),
  staff.attach_draft_pdf(uuid, uuid, text, text), staff.publish_pay_period(uuid, uuid[]),
  staff.discard_payslip_drafts(uuid, uuid[], text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Storage: no overwrite, ever. Payroll may only add new objects under imports/ or slips/.
-- ---------------------------------------------------------------------------
drop policy qspd_staff_payroll_update on storage.objects;
drop policy qspd_staff_payroll_insert on storage.objects;
create policy qspd_staff_payroll_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'staff-payroll' and staff.is_payroll()
              and (name like 'imports/%' or name ~ '^slips/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}-[A-Za-z0-9_-]{6,64}\.pdf$'));
