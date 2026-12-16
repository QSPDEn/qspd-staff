-- QSPD Staff: use imported fingerprint-scanner rows as DRAFT units on the payroll worksheet.
--
-- Rules kept here (user, 4-15 Dec 2026):
-- * Scanner data only PROPOSES units (days worked, OT hours, holiday hours). Payroll fills them into a draft
--   period with one button and may change every figure. The proposal is kept next to the saved units, so the
--   screen shows which figures still come from the scan and which ones HR changed (who/when is in audit_log).
-- * A day with no scan, the scanner's "ขาด"=Y, or a scan-in without scan-out is never an absence and never a
--   deduction: it is shown as "รอตรวจ" and not counted as a worked day. Late minutes are shown only.
-- * OT is the scanner's own "นับ OT" figure (counted from the scheduled end, in steps the scanner applies).
--   Hours are stored as plain hours; the 1.5x / 3x multiplier is applied once by the formulas.
-- * Security guards (รปภ.) get no automatic figures.
-- * Only a DRAFT period can be filled. Reviewed / closed / paid periods are untouched.
-- * Company holidays are entered by HR (none pre-filled). A scan on a company holiday or a weekly rest day
--   is proposed as holiday work, not as a normal worked day.
-- * Writing day_statuses from scans writes only 'worked', only on days that have both scans, and never
--   replaces a status HR already entered. Absences are still confirmed by HR only.
--
-- Objects outside schema "staff": none.

-- ---------------------------------------------------------------------------
-- 1. Company holidays (HR enters them; empty by default)
-- ---------------------------------------------------------------------------
create table staff.company_holidays (
  id           uuid primary key default gen_random_uuid(),
  holiday_date date not null unique,
  name         text not null check (length(trim(name)) > 0),
  note         text,
  created_by   uuid references staff.employees (id) default staff.current_employee_id(),
  created_at   timestamptz not null default now()
);
create trigger audit after insert or update or delete on staff.company_holidays
  for each row execute function staff.write_audit();

alter table staff.company_holidays enable row level security;
create policy holidays_read on staff.company_holidays for select to authenticated using (true);
revoke all on staff.company_holidays from public, anon, authenticated;
grant select on staff.company_holidays to authenticated;
grant all on staff.company_holidays to service_role;

-- A holiday may not be added or removed on a date inside a period that is no longer a draft
-- (reviewed / closed / paid) or whose slips are published.
create function staff.holiday_date_locked(p_date date) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from staff.pay_periods p where p_date between p.start_date and p.end_date
                 and (p.payroll_status <> 'draft' or p.status = 'published'))
$$;

create function staff.set_company_holiday(p_date date, p_name text, p_remove boolean default false, p_note text default null)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not (staff.is_hr() or staff.is_payroll()) then
    raise exception 'only HR or payroll may do this' using errcode = '42501';
  end if;
  if p_date is null then raise exception 'ต้องระบุวันที่'; end if;
  if staff.holiday_date_locked(p_date) then
    raise exception 'วันที่ % อยู่ในงวดที่ตรวจ/ปิด/จ่าย/เผยแพร่แล้ว แก้วันหยุดไม่ได้', p_date using errcode = '42501';
  end if;
  if p_remove then
    delete from staff.company_holidays where holiday_date = p_date;
  else
    if length(trim(coalesce(p_name, ''))) = 0 then raise exception 'ต้องระบุชื่อวันหยุด'; end if;
    insert into staff.company_holidays (holiday_date, name, note) values (p_date, trim(p_name), nullif(trim(p_note), ''))
    on conflict (holiday_date) do update set name = excluded.name, note = excluded.note;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. The scan proposal stored with the units it was applied to
-- ---------------------------------------------------------------------------
alter table staff.payroll_inputs
  add column scan_proposal   jsonb,          -- {days_worked, ot_hours, holiday_work_hours, holiday_ot_hours, ...} last applied
  add column scan_applied_at timestamptz,
  add column scan_applied_by uuid references staff.employees (id),
  add check ((scan_proposal is null) = (scan_applied_at is null)),
  -- Days worked on a company holiday / weekly rest day: earn per-day allowance and skill pay (section 9).
  add column holiday_worked_days numeric(5, 2) not null default 0 check (holiday_worked_days >= 0);

-- ---------------------------------------------------------------------------
-- 3. Per person, per day: what the active scanner rows say (internal; callers check rights)
-- ---------------------------------------------------------------------------
-- outcome:
--   worked           working day, scan-in and scan-out           -> 1 worked day, OT = scanner "นับ OT"
--   in_only          working day, only one of the two scans       -> รอตรวจ, not counted
--   no_scan          working day, no times (or no row at all)     -> รอตรวจ, never an absence
--   summary_only     only a daily-summary row (no reliable out)   -> รอตรวจ, not counted
--   holiday_worked   company holiday / weekly rest day with both scans -> holiday hours + holiday OT
--   holiday_partial  company holiday / rest day with one scan     -> รอตรวจ, not counted
--   holiday          company holiday, no scan
--   rest_day         weekly rest day, no scan
--   not_employed     before hire date / after leaving
-- conflict = an unresolved import conflict exists for that person and day (the active row may still change).
create function staff.scan_day_proposals(p_period_id uuid, p_employee_ids uuid[] default null)
returns table (employee_id uuid, work_date date, day_type text, outcome text, conflict boolean,
               scan_row_id uuid, batch_id uuid, in_time time, out_time time, late_minutes integer,
               early_minutes integer, ot_minutes integer, ot_count numeric, absent_flag boolean,
               worked_days numeric, ot_hours numeric, holiday_hours numeric, holiday_ot_hours numeric)
language sql stable security definer set search_path = '' as $$
  with per as (select * from staff.pay_periods where id = p_period_id),
  s as (select * from staff.settings limit 1),
  people as (
    select e.id, e.employee_code, e.hired_on, e.left_on,
           coalesce(pr.rest_weekdays, array[(select weekly_rest_dow from s)]::smallint[]) as rest
    from staff.payroll_profiles pr join staff.employees e on e.id = pr.employee_id
    where (p_employee_ids is null or e.id = any (p_employee_ids))
  ),
  days as (
    select p.id as employee_id, p.employee_code, d::date as work_date,
      case when (p.hired_on is not null and d::date < p.hired_on) or (p.left_on is not null and d::date > p.left_on) then 'not_employed'
           when exists (select 1 from staff.company_holidays h where h.holiday_date = d::date) then 'holiday'
           when extract(dow from d)::smallint = any (p.rest) then 'rest_day'
           else 'workday' end as day_type
    from people p, per, generate_series(per.start_date, per.end_date, interval '1 day') d
  ),
  joined as (
    select d.*, r.id as rid, r.batch_id, r.in_time, r.out_time, r.late_minutes, r.early_minutes, r.ot_minutes,
           r.ot_count, coalesce(r.absent_flag, false) as absent_flag,
           exists (select 1 from staff.scan_import_rows x where x.data_date = d.work_date and x.scanner_code = d.employee_code
                   and x.row_group = 'presence' and x.state = 'active' and x.kind = 'scanned') as summary_scan,
           exists (select 1 from staff.scan_import_rows x where x.data_date = d.work_date and x.scanner_code = d.employee_code
                   and x.state = 'pending_conflict') as conflict
    from days d
    left join staff.scan_import_rows r on r.data_date = d.work_date and r.scanner_code = d.employee_code
         and r.row_group = 'report_day' and r.state = 'active'
  ),
  classed as (
    select j.*,
      case
        when j.day_type = 'not_employed' then 'not_employed'
        when j.day_type in ('holiday', 'rest_day') then
          case when j.in_time is not null and j.out_time is not null then 'holiday_worked'
               when j.in_time is not null or j.out_time is not null or (j.rid is null and j.summary_scan) then 'holiday_partial'
               else j.day_type end
        when j.in_time is not null and j.out_time is not null then 'worked'
        when j.in_time is not null or j.out_time is not null then 'in_only'
        when j.rid is null and j.summary_scan then 'summary_only'
        else 'no_scan'
      end as outcome
    from joined j
  )
  select c.employee_id, c.work_date, c.day_type, c.outcome, c.conflict, c.rid, c.batch_id, c.in_time, c.out_time,
    c.late_minutes, c.early_minutes, c.ot_minutes, c.ot_count, c.absent_flag,
    case when c.outcome = 'worked' then 1 else 0 end::numeric,
    case when c.outcome = 'worked' then coalesce(c.ot_count, 0) else 0 end::numeric,
    -- Holiday hours inside the normal schedule (start..end minus the unpaid break), capped at normal hours/day.
    case when c.outcome = 'holiday_worked' then
      least((select normal_hours_per_day from s), trunc(
        floor(greatest(0,
          extract(epoch from (least(c.out_time, (select work_end_time from s)) - greatest(c.in_time, (select work_start_time from s))))
          - greatest(0, extract(epoch from (least(c.out_time, (select break_end_time from s)) - greatest(c.in_time, (select break_start_time from s))))))
          / 60) / 60.0, 2))
    else 0 end::numeric,
    case when c.outcome = 'holiday_worked' then coalesce(c.ot_count, 0) else 0 end::numeric
  from classed c
$$;

-- ---------------------------------------------------------------------------
-- 4. Per person totals for a period (what "ดึงจากสแกน" would fill)
-- ---------------------------------------------------------------------------
create function staff.scan_proposal_totals(p_period_id uuid, p_employee_ids uuid[] default null)
returns table (employee_id uuid, proposal jsonb)
language sql stable security definer set search_path = '' as $$
  select d.employee_id, jsonb_build_object(
    'days_worked', sum(d.worked_days),
    'ot_hours', sum(d.ot_hours),
    'holiday_work_hours', sum(d.holiday_hours),
    'holiday_ot_hours', sum(d.holiday_ot_hours),
    'holiday_worked_days', count(*) filter (where d.outcome = 'holiday_worked'),
    'late_days', count(*) filter (where coalesce(d.late_minutes, 0) > 0),
    'late_minutes', coalesce(sum(d.late_minutes), 0),
    'early_days', count(*) filter (where coalesce(d.early_minutes, 0) > 0 and d.outcome = 'worked'),
    'pending_days', count(*) filter (where d.outcome in ('in_only', 'no_scan', 'summary_only', 'holiday_partial') or d.conflict),
    'no_scan_days', count(*) filter (where d.outcome = 'no_scan'),
    'in_only_days', count(*) filter (where d.outcome in ('in_only', 'holiday_partial')),
    'summary_only_days', count(*) filter (where d.outcome = 'summary_only'),
    'conflict_days', count(*) filter (where d.conflict),
    'company_holidays', count(*) filter (where d.day_type = 'holiday'),
    'scan_rows', count(d.scan_row_id),
    'batches', coalesce(jsonb_agg(distinct d.batch_id) filter (where d.batch_id is not null), '[]'::jsonb))
  from staff.scan_day_proposals(p_period_id, p_employee_ids) d
  group by d.employee_id
$$;

-- Public read: the per-day table and the totals, for payroll users.

create function staff.scan_payroll_days(p_period_id uuid, p_employee_id uuid)
returns table (work_date date, day_type text, outcome text, conflict boolean, in_time time, out_time time,
               late_minutes integer, early_minutes integer, ot_minutes integer, ot_count numeric, absent_flag boolean,
               worked_days numeric, ot_hours numeric, holiday_hours numeric, holiday_ot_hours numeric, day_status text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform staff.require_payroll();
  return query
    select d.work_date, d.day_type, d.outcome, d.conflict, d.in_time, d.out_time, d.late_minutes, d.early_minutes,
      d.ot_minutes, d.ot_count, d.absent_flag, d.worked_days, d.ot_hours, d.holiday_hours, d.holiday_ot_hours, ds.status
    from staff.scan_day_proposals(p_period_id, array[p_employee_id]) d
    left join staff.day_statuses ds on ds.employee_id = d.employee_id and ds.work_date = d.work_date
    order by d.work_date;
end
$$;

create function staff.scan_payroll_proposals(p_period_id uuid)
returns table (employee_id uuid, proposal jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform staff.require_payroll();
  return query select t.employee_id, t.proposal from staff.scan_proposal_totals(p_period_id) t;
end
$$;

-- ---------------------------------------------------------------------------
-- 5. Fill the units of a DRAFT period from the scan proposal
-- ---------------------------------------------------------------------------
-- For each unit: a figure HR has not changed since the last fill (or a 0 on a person never filled) takes the
-- new scan figure; a figure HR changed is kept and reported. "ตรวจเวลาทำงานแล้ว" is cleared when anything
-- changes, so the period cannot be reviewed until payroll checks the person again.
create function staff.apply_scan_to_payroll(p_period_id uuid, p_employee_ids uuid[] default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period  staff.pay_periods;
  v_t       record;
  v_i       staff.payroll_inputs;
  v_prof    staff.payroll_profiles;
  v_fields  text[] := array['days_worked', 'holiday_worked_days', 'ot_hours', 'holiday_work_hours', 'holiday_ot_hours'];
  v_f       text;
  v_cur     numeric;
  v_old     numeric;
  v_new     numeric;
  v_set     jsonb;
  v_kept    jsonb := '[]';
  v_created int := 0;
  v_updated int := 0;
  v_same    int := 0;
  v_guards  jsonb := '[]';
  v_code    text;
begin
  perform staff.require_payroll();
  select * into v_period from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  if v_period.payroll_status <> 'draft' or v_period.status = 'published' then
    raise exception 'งวดนี้ไม่ใช่ร่าง (%), ดึงข้อมูลสแกนไม่ได้', v_period.payroll_status using errcode = '42501';
  end if;

  for v_t in select t.employee_id, t.proposal from staff.scan_proposal_totals(p_period_id, p_employee_ids) t loop
    select * into v_prof from staff.payroll_profiles where employee_id = v_t.employee_id;
    select employee_code into v_code from staff.employees where id = v_t.employee_id;
    if v_prof.pay_group = 'security_guard' then
      v_guards := v_guards || to_jsonb(v_code);
      continue;
    end if;
    -- Nothing to propose and nothing filled before: leave the person alone.
    select * into v_i from staff.payroll_inputs where period_id = p_period_id and employee_id = v_t.employee_id for update;
    if not found and (v_t.proposal ->> 'scan_rows')::int = 0 then continue; end if;

    if not found then
      insert into staff.payroll_inputs (period_id, employee_id, days_worked, holiday_worked_days, ot_hours, holiday_work_hours, holiday_ot_hours,
        attendance_checked, scan_proposal, scan_applied_at, scan_applied_by)
      values (p_period_id, v_t.employee_id, (v_t.proposal ->> 'days_worked')::numeric,
        (v_t.proposal ->> 'holiday_worked_days')::numeric, (v_t.proposal ->> 'ot_hours')::numeric,
        (v_t.proposal ->> 'holiday_work_hours')::numeric, (v_t.proposal ->> 'holiday_ot_hours')::numeric,
        false, v_t.proposal, now(), staff.current_employee_id());
      v_created := v_created + 1;
      continue;
    end if;

    v_set := '{}';
    foreach v_f in array v_fields loop
      v_cur := (to_jsonb(v_i) ->> v_f)::numeric;
      v_old := (v_i.scan_proposal ->> v_f)::numeric;
      v_new := (v_t.proposal ->> v_f)::numeric;
      if v_cur = v_new then continue; end if;
      if (v_old is not null and v_cur = v_old) or (v_old is null and v_cur = 0) then
        v_set := v_set || jsonb_build_object(v_f, v_new);
      else
        v_kept := v_kept || jsonb_build_object('employee_code', v_code, 'field', v_f, 'kept', v_cur, 'scan', v_new);
      end if;
    end loop;

    if v_set = '{}' and v_i.scan_proposal is not distinct from v_t.proposal then
      v_same := v_same + 1;
      continue;
    end if;
    update staff.payroll_inputs set
      days_worked        = coalesce((v_set ->> 'days_worked')::numeric, days_worked),
      holiday_worked_days = coalesce((v_set ->> 'holiday_worked_days')::numeric, holiday_worked_days),
      ot_hours           = coalesce((v_set ->> 'ot_hours')::numeric, ot_hours),
      holiday_work_hours = coalesce((v_set ->> 'holiday_work_hours')::numeric, holiday_work_hours),
      holiday_ot_hours   = coalesce((v_set ->> 'holiday_ot_hours')::numeric, holiday_ot_hours),
      attendance_checked = case when v_set = '{}' then attendance_checked else false end,
      scan_proposal = v_t.proposal, scan_applied_at = now(), scan_applied_by = staff.current_employee_id(),
      updated_by = staff.current_employee_id()
    where id = v_i.id;
    v_updated := v_updated + 1;
  end loop;

  perform staff.log_payroll(p_period_id, null, 'scan_applied', null,
    jsonb_build_object('created', v_created, 'updated', v_updated, 'unchanged', v_same, 'kept_manual', v_kept,
                       'guards_skipped', v_guards, 'employees', to_jsonb(p_employee_ids)));
  return jsonb_build_object('created', v_created, 'updated', v_updated, 'unchanged', v_same, 'kept_manual', v_kept,
                            'guards_skipped', v_guards);
end
$$;

-- ---------------------------------------------------------------------------
-- 6. Mark days that have both scans as 'worked' (never anything else, never over HR's own entry)
-- ---------------------------------------------------------------------------
create function staff.mark_scanned_days_worked(p_period_id uuid, p_employee_ids uuid[] default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period staff.pay_periods;
  v_n int;
begin
  if not (staff.is_hr() or staff.is_payroll()) then
    raise exception 'only HR or payroll may do this' using errcode = '42501';
  end if;
  select * into v_period from staff.pay_periods where id = p_period_id;
  if not found then raise exception 'pay period not found'; end if;
  if v_period.payroll_status <> 'draft' or v_period.status = 'published' then
    raise exception 'งวดนี้ไม่ใช่ร่าง (%), บันทึกวันทำงานจากสแกนไม่ได้', v_period.payroll_status using errcode = '42501';
  end if;
  insert into staff.day_statuses (employee_id, work_date, status, note)
  select d.employee_id, d.work_date, 'worked', 'จากสแกนนิ้ว (มีสแกนเข้าและออก)'
  from staff.scan_day_proposals(p_period_id, p_employee_ids) d
  join staff.payroll_profiles pr on pr.employee_id = d.employee_id and pr.pay_group <> 'security_guard'
  where d.outcome in ('worked', 'holiday_worked') and not d.conflict
  on conflict (employee_id, work_date) do nothing;
  get diagnostics v_n = row_count;
  perform staff.log_payroll(p_period_id, null, 'scan_days_marked', null, jsonb_build_object('rows', v_n));
  return jsonb_build_object('rows', v_n);
end
$$;

-- ---------------------------------------------------------------------------
-- 7. Period checks: two more open items
-- ---------------------------------------------------------------------------
--  8 scan_changed      the scanner data changed after the last fill (new import, conflict resolved, cancel)
--  9 units_after_lines units were changed (for example by a fill) after the person's lines were saved,
--                      so calculated lines may be out of date until the person is saved again
create or replace function staff.payroll_period_issues(p_period_id uuid)
returns table (sort int, code text, employee_code text, message text)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare v staff.pay_periods;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id;
  if not found then raise exception 'pay period not found'; end if;
  if not exists (select 1 from staff.payroll_lines where period_id = p_period_id) then
    return query select 1, 'no_lines', null::text, 'งวดนี้ยังไม่มีรายการ';
  end if;
  if exists (select 1 from staff.payroll_lines where period_id = p_period_id and item_code = 'SSO')
     and not v.company_report_month_confirmed then
    return query select 2, 'report_month', null::text, 'ยังไม่ยืนยันเดือนรายงานประกันสังคมของบริษัท';
  end if;
  return query
    select 3, 'attendance', e.employee_code, 'ยังไม่ยืนยันว่าตรวจวันทำงาน/ลา/วันหยุดแล้ว'
    from (select distinct employee_id from staff.payroll_lines where period_id = p_period_id) x
    join staff.employees e on e.id = x.employee_id
    left join staff.payroll_inputs i on i.period_id = p_period_id and i.employee_id = x.employee_id
    where not coalesce(i.attendance_checked, false) order by e.employee_code;
  return query
    select 4, 'profile', e.employee_code, 'ยังไม่ยืนยันวิธีหักประกันสังคม/ภาษีรายบุคคล'
    from (select distinct employee_id from staff.payroll_lines where period_id = p_period_id) x
    join staff.employees e on e.id = x.employee_id
    join staff.payroll_profiles pr on pr.employee_id = x.employee_id
    where pr.sso_mode = 'unconfirmed' or pr.tax_mode = 'unconfirmed' order by e.employee_code;
  return query
    select 5, 'diligence_stale', e.employee_code, 'ผลเบี้ยขยันถูกแก้หรือรอตรวจ ต้องดึงผลล่าสุดใหม่'
    from staff.payroll_lines l join staff.diligence_results r on r.id = l.register_id
    join staff.employees e on e.id = l.employee_id
    where l.period_id = p_period_id and l.item_code = 'DILIGENCE' and (r.status <> 'current' or r.needs_review)
    order by e.employee_code;
  if extract(day from v.end_date) = 25 then
    return query
      select 6, 'diligence_open', e.employee_code,
        case when r.id is null then 'ยังไม่ประเมินเบี้ยขยันรอบนี้'
             when r.result = 'needs_decision' then 'เบี้ยขยัน: รอผู้ใช้ตัดสินกรณีเริ่มงานกลางรอบ'
             else 'เบี้ยขยัน: รอตรวจสิทธิ' end
      from (select distinct employee_id from staff.payroll_lines where period_id = p_period_id) x
      join staff.employees e on e.id = x.employee_id
      join staff.payroll_profiles pr on pr.employee_id = x.employee_id and pr.diligence_mode = 'eligible'
      left join staff.diligence_results r on r.employee_id = x.employee_id and r.status = 'current'
        and r.round_month = date_trunc('month', v.end_date)::date
      where r.id is null or r.result in ('pending', 'needs_decision') or r.needs_review order by e.employee_code;
  end if;
  return query
    select 7, 'manual_review', e.employee_code, it.name || ': ยอดกรอกเองไม่มีผู้ตรวจ/หลักฐาน'
    from staff.payroll_lines l join staff.pay_items it on it.code = l.item_code
    join staff.employees e on e.id = l.employee_id
    where l.period_id = p_period_id and l.source = 'manual' and (l.reviewed_at is null or l.evidence_ref is null)
    order by e.employee_code;
  -- New (scan bridge).
  if v.payroll_status = 'draft' then
    return query
      select 8, 'scan_changed', e.employee_code, 'ข้อมูลสแกนเปลี่ยนหลังดึงครั้งล่าสุด กด “ดึงจากสแกน” อีกครั้งหรือตรวจค่าที่กรอก'
      from staff.payroll_inputs i
      join staff.employees e on e.id = i.employee_id
      join staff.scan_proposal_totals(p_period_id) t on t.employee_id = i.employee_id
      where i.period_id = p_period_id and i.scan_proposal is not null
        and (select bool_or((i.scan_proposal ->> f)::numeric is distinct from (t.proposal ->> f)::numeric)
             from unnest(array['days_worked', 'holiday_worked_days', 'ot_hours', 'holiday_work_hours', 'holiday_ot_hours',
                               'pending_days', 'conflict_days']) f)
      order by e.employee_code;
  end if;
  return query
    select 9, 'units_after_lines', e.employee_code, 'หน่วย (วัน/ชม.) เปลี่ยนหลังบันทึกรายการ เปิดคนนี้แล้วกดบันทึกใหม่เพื่อคำนวณยอดตามหน่วยล่าสุด'
    from staff.payroll_inputs i
    join staff.employees e on e.id = i.employee_id
    where i.period_id = p_period_id
      and exists (select 1 from staff.payroll_lines l where l.period_id = p_period_id and l.employee_id = i.employee_id)
      and i.updated_at > (select max(l.updated_at) from staff.payroll_lines l
                          where l.period_id = p_period_id and l.employee_id = i.employee_id)
    order by e.employee_code;
end
$$;

-- ---------------------------------------------------------------------------
-- 9. Days worked on a company holiday or weekly rest day (user, 16 Dec 2026): they earn the per-day
--    allowance (R) and skill pay (S) like any day worked. Kept as their own unit so the daily wage is not paid
--    twice (holiday work is paid through the holiday-hours formulas).
-- ---------------------------------------------------------------------------
-- (column holiday_worked_days is added in section 2)

update staff.formula_rules set note = coalesce(note, '') || ' · รวมวันทำงานในวันหยุด/วันหยุดประจำสัปดาห์ (ผู้ใช้ยืนยัน 16 ธ.ค. 2569)'
 where code in ('R_DAY', 'S_DAY');

-- Same as 20261212000100 except R_DAY / S_DAY count days_worked + holiday_worked_days.
create or replace function staff.expected_calc_amount(p_formula text, p_period staff.pay_periods, p_employee uuid, p_basis text)
returns numeric
language plpgsql stable security definer set search_path = '' as $$
declare
  r staff.pay_rates;
  i staff.payroll_inputs;
  e staff.employees;
  h numeric;
begin
  select * into r from staff.pay_rates where employee_id = p_employee and effective_from <= p_period.end_date
  order by effective_from desc limit 1;
  if not found then raise exception 'ยังไม่มีอัตราจากชีตฐานเงินเดือนที่มีผลในงวดนี้ ตรวจยอดสูตรไม่ได้'; end if;
  select * into i from staff.payroll_inputs where period_id = p_period.id and employee_id = p_employee;
  select * into e from staff.employees where id = p_employee;
  select normal_hours_per_day into h from staff.settings limit 1;
  if p_formula in ('W1', 'W2') then
    if p_basis <> 'monthly' or r.monthly_salary is null then
      raise exception 'สูตร % ใช้ได้เฉพาะพนักงานรายเดือนที่มีเงินเดือนในชีต', p_formula;
    end if;
    if (e.hired_on > p_period.start_date and e.hired_on <= p_period.end_date)
       or (e.left_on >= p_period.start_date and e.left_on < p_period.end_date)
       or exists (select 1 from staff.pay_rates x where x.employee_id = p_employee
                  and x.effective_from > p_period.start_date and x.effective_from <= p_period.end_date) then
      raise exception 'เข้า/ออก/เปลี่ยนเงินเดือนกลางงวด ใช้ W4 (กรอกยอดที่ตรวจแล้ว) ไม่ใช้ %', p_formula using errcode = '42501';
    end if;
    if p_formula = 'W1' then
      if coalesce(i.unpaid_leave_hours, 0) > 0 then raise exception 'มีชั่วโมงลาไม่รับค่าจ้าง ใช้ W2 ไม่ใช่ W1'; end if;
      return round(r.monthly_salary / 2, 2);
    end if;
    return greatest(0, round(r.monthly_salary / 2, 2) - round(r.monthly_salary / 30 / h * coalesce(i.unpaid_leave_hours, 0), 2));
  elsif p_formula = 'R_DAY' then
    return round(coalesce(r.allowance_per_day, 0) * (coalesce(i.days_worked, 0) + coalesce(i.holiday_worked_days, 0)), 2);
  elsif p_formula = 'S_DAY' then
    return round(coalesce(r.skill_per_day, 0) * (coalesce(i.days_worked, 0) + coalesce(i.holiday_worked_days, 0)), 2);
  end if;
  return null;
end
$$;

-- Same as 20261212000100 except it also saves holiday_worked_days.
create or replace function staff.save_payroll_employee(p_period_id uuid, p_employee_id uuid, p_inputs jsonb, p_lines jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_period  staff.pay_periods;
  v_prof    staff.payroll_profiles;
  v_line    jsonb;
  v_item    staff.pay_items;
  v_src     text;
  v_formula text;
  v_amt     numeric;
  v_reg     uuid;
  v_note    text;
  v_inc     numeric := 0;
  v_ded     numeric := 0;
  v_reason  text;
  v_evid    text;
  v_olds    jsonb;
  v_hit     int;
  v_exp     numeric;
  v_rby     uuid;
  v_rat     timestamptz;
begin
  perform staff.require_payroll();
  select * into v_period from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  if v_period.payroll_status <> 'draft' then
    raise exception 'งวดนี้ไม่ใช่ร่าง (%), ต้องย้อนเป็นร่างก่อนแก้ไข', v_period.payroll_status using errcode = '42501';
  end if;
  select * into v_prof from staff.payroll_profiles where employee_id = p_employee_id;
  if not found then raise exception 'ยังไม่ได้ตั้งค่าผู้รับเงินของพนักงานคนนี้'; end if;
  if jsonb_typeof(coalesce(p_lines, '[]')) <> 'array' then raise exception 'p_lines must be an array'; end if;

  insert into staff.payroll_inputs as i (period_id, employee_id, days_worked, paid_holiday_days, paid_leave_days,
    unpaid_days, unpaid_leave_hours, ot_hours, holiday_work_hours, holiday_ot_hours, holiday_worked_days, attendance_checked, note)
  values (p_period_id, p_employee_id,
    coalesce((p_inputs ->> 'days_worked')::numeric, 0), coalesce((p_inputs ->> 'paid_holiday_days')::numeric, 0),
    coalesce((p_inputs ->> 'paid_leave_days')::numeric, 0), coalesce((p_inputs ->> 'unpaid_days')::numeric, 0),
    coalesce((p_inputs ->> 'unpaid_leave_hours')::numeric, 0),
    coalesce((p_inputs ->> 'ot_hours')::numeric, 0), coalesce((p_inputs ->> 'holiday_work_hours')::numeric, 0),
    coalesce((p_inputs ->> 'holiday_ot_hours')::numeric, 0), coalesce((p_inputs ->> 'holiday_worked_days')::numeric, 0),
    coalesce((p_inputs ->> 'attendance_checked')::boolean, false),
    nullif(trim(p_inputs ->> 'note'), ''))
  on conflict (period_id, employee_id) do update set
    days_worked = excluded.days_worked, paid_holiday_days = excluded.paid_holiday_days,
    paid_leave_days = excluded.paid_leave_days, unpaid_days = excluded.unpaid_days,
    unpaid_leave_hours = excluded.unpaid_leave_hours, ot_hours = excluded.ot_hours,
    holiday_work_hours = excluded.holiday_work_hours, holiday_ot_hours = excluded.holiday_ot_hours,
    holiday_worked_days = excluded.holiday_worked_days,
    attendance_checked = excluded.attendance_checked, note = excluded.note, updated_by = staff.current_employee_id();

  -- Keep the previous review stamp of an unchanged manual line (same item, amount, reason and evidence).
  select coalesce(jsonb_agg(to_jsonb(l)), '[]') into v_olds from staff.payroll_lines l
  where l.period_id = p_period_id and l.employee_id = p_employee_id and l.source = 'manual';
  delete from staff.payroll_lines where period_id = p_period_id and employee_id = p_employee_id;

  for v_line in select * from jsonb_array_elements(coalesce(p_lines, '[]')) loop
    select * into v_item from staff.pay_items where code = v_line ->> 'item_code' and active;
    if not found then raise exception 'ไม่รู้จักรายการ %', v_line ->> 'item_code'; end if;
    v_src := v_line ->> 'source';
    v_amt := (v_line ->> 'amount')::numeric;
    v_note := nullif(trim(v_line ->> 'note'), '');
    v_formula := null;
    v_reg := null;
    v_reason := nullif(trim(v_line ->> 'review_reason'), '');
    v_evid := nullif(trim(v_line ->> 'evidence_ref'), '');
    v_rby := null;
    v_rat := null;
    if v_amt is null or v_amt < 0 or v_amt <> round(v_amt, 2) then
      raise exception 'ยอด % ของ % ไม่ถูกต้อง', v_line ->> 'amount', v_item.name;
    end if;
    if v_amt = 0 and v_src <> 'register' then continue; end if;

    if v_src = 'calc' then
      if v_item.register_kind is not null then
        raise exception '% ต้องดึงจากทะเบียน/ผลประเมินเท่านั้น ห้ามส่งเป็นยอดสูตร', v_item.name using errcode = '42501';
      end if;
      if v_prof.pay_group = 'security_guard' then
        raise exception 'รปภ. ใช้ได้เฉพาะยอดที่ตรวจแล้ว (รอตรวจสูตรเฉพาะ รปภ.) ห้ามใช้สูตรพนักงานทั่วไป' using errcode = '42501';
      end if;
      v_formula := v_line ->> 'formula_code';
      if v_formula is null or not (v_formula = v_item.formula_code
          or (v_item.code = 'HOLIDAY_WORK' and v_formula in ('D1', 'D2'))
          or (v_item.code = 'WAGE_MONTHLY' and v_formula = 'W2')) then
        raise exception 'สูตร % ใช้กับ % ไม่ได้', v_formula, v_item.name;
      end if;
      if v_formula = 'W2' and not exists (select 1 from staff.formula_rules where code = 'W2'
                                          and effective_from <= v_period.end_date) then
        raise exception 'นโยบายลาไม่รับค่าจ้าง (W2) ยังไม่มีผลในงวดนี้' using errcode = '42501';
      end if;
      if not staff.formula_enabled(v_formula) or (v_item.code = 'SSO' and not staff.formula_enabled('S1')) then
        raise exception 'สูตร % ยังไม่เปิดใช้กับเงินจริง ให้กรอกยอดที่ตรวจแล้วแทน', v_formula using errcode = '42501';
      end if;
      if v_formula in ('O1', 'D1', 'D2', 'O2')
         and not (staff.formula_enabled('H1') or staff.formula_enabled('H2')) then
        raise exception 'ต้องเปิดใช้สูตรอัตราต่อชั่วโมง (H1/H2) ก่อนคำนวณ OT' using errcode = '42501';
      end if;
      v_exp := staff.expected_calc_amount(v_formula, v_period, p_employee_id, v_prof.pay_basis);
      if v_exp is null then
        raise exception 'สูตร % ยังไม่มีการตรวจยอดฝั่งฐานข้อมูล ให้กรอกยอดที่ตรวจแล้วแทน', v_formula using errcode = '42501';
      end if;
      if v_exp <> v_amt then
        raise exception 'ยอดสูตร % ของ % ไม่ตรงกับที่ระบบคำนวณ (ส่งมา % ระบบได้ %)', v_formula, v_item.name, v_amt, v_exp
          using errcode = '23514';
      end if;
    elsif v_src = 'register' then
      if v_item.register_kind is null then raise exception '% ไม่ใช่รายการจากทะเบียน', v_item.name; end if;
      v_reg := (v_line ->> 'register_id')::uuid;
      perform staff.check_register_line(v_item.register_kind, v_reg, p_employee_id, v_period, v_amt);
    elsif v_src = 'manual' then
      if v_item.register_kind is not null then
        raise exception '% ต้องดึงจากทะเบียน แก้ยอดที่ทะเบียน', v_item.name;
      end if;
      if v_item.code in ('OTHER_INCOME', 'OTHER_DEDUCTION', 'WAGE_ADJUST') and v_note is null then
        raise exception '% ต้องระบุเหตุผล', v_item.name;
      end if;
      if length(coalesce(v_reason, '')) < 5 or length(coalesce(v_evid, '')) < 2 then
        raise exception 'ยอดที่กรอกเองของ % ต้องระบุเหตุผลการตรวจ (อย่างน้อย 5 ตัวอักษร) และหลักฐานอ้างอิง', v_item.name
          using errcode = '23514';
      end if;
      select o.ord - 1 into v_hit from jsonb_array_elements(v_olds) with ordinality o(x, ord)
      where o.x ->> 'item_code' = v_item.code and (o.x ->> 'amount')::numeric = v_amt
        and o.x ->> 'review_reason' = v_reason and o.x ->> 'evidence_ref' = v_evid
      limit 1;
      if v_hit is not null then
        v_rby := (v_olds -> v_hit ->> 'reviewed_by')::uuid; v_rat := (v_olds -> v_hit ->> 'reviewed_at')::timestamptz;
        v_olds := v_olds - v_hit;
      else
        v_rby := staff.current_employee_id(); v_rat := now();
      end if;
    else
      raise exception 'source must be calc, manual or register';
    end if;

    if v_item.code = 'DILIGENCE' and v_prof.diligence_mode <> 'eligible' then
      raise exception 'ยังไม่ยืนยันสิทธิเบี้ยขยันของพนักงานคนนี้' using errcode = '42501';
    end if;
    if v_item.code = 'SSO' and v_prof.sso_mode <> 'deduct' then
      raise exception 'ยังไม่ได้ตั้งให้หักประกันสังคมของพนักงานคนนี้';
    end if;
    if v_item.code in ('FUND_EMPLOYEE', 'FUND_EMPLOYER') and (v_prof.fund_mode <> 'member' or not coalesce((
        select f.enabled from staff.fund_settings f where f.effective_from <= coalesce(v_period.pay_date, v_period.end_date)
        order by f.effective_from desc limit 1), false)) then
      raise exception 'กองทุนสงเคราะห์ลูกจ้างยังไม่เปิดหัก (รอบัญชียืนยันอัตราและผู้เข้าร่วม)' using errcode = '42501';
    end if;

    insert into staff.payroll_lines (period_id, employee_id, item_code, source, formula_code, quantity, rate, amount,
      register_id, note, suggested_amount, suggested_formula, review_reason, evidence_ref, reviewed_by, reviewed_at)
    values (p_period_id, p_employee_id, v_item.code, v_src, v_formula, (v_line ->> 'quantity')::numeric,
      (v_line ->> 'rate')::numeric, v_amt, v_reg, v_note,
      case when v_src = 'manual' then (v_line ->> 'suggested_amount')::numeric end,
      case when v_src = 'manual' then nullif(v_line ->> 'suggested_formula', '') end,
      case when v_src = 'manual' then v_reason end, case when v_src = 'manual' then v_evid end, v_rby, v_rat);
    if v_item.kind = 'income' then v_inc := v_inc + v_amt;
    elsif v_item.kind = 'deduction' then v_ded := v_ded + v_amt; end if;
  end loop;

  perform staff.log_payroll(p_period_id, p_employee_id, 'save', null,
    jsonb_build_object('inputs', p_inputs, 'lines', p_lines));
  return jsonb_build_object('income', v_inc, 'deduction', v_ded, 'net', v_inc - v_ded,
    'warnings', case when v_inc - v_ded < 0 then jsonb_build_array('รายการหักมากกว่ารายได้') else '[]'::jsonb end);
end
$$;

-- ---------------------------------------------------------------------------
-- 8. Rights
-- ---------------------------------------------------------------------------
revoke all on function staff.holiday_date_locked(date), staff.scan_day_proposals(uuid, uuid[]),
  staff.scan_proposal_totals(uuid, uuid[]) from public, anon, authenticated;
revoke all on function staff.set_company_holiday(date, text, boolean, text), staff.scan_payroll_days(uuid, uuid),
  staff.scan_payroll_proposals(uuid), staff.apply_scan_to_payroll(uuid, uuid[]),
  staff.mark_scanned_days_worked(uuid, uuid[]) from public, anon;
grant execute on function staff.set_company_holiday(date, text, boolean, text), staff.scan_payroll_days(uuid, uuid),
  staff.scan_payroll_proposals(uuid), staff.apply_scan_to_payroll(uuid, uuid[]),
  staff.mark_scanned_days_worked(uuid, uuid[]) to authenticated;
