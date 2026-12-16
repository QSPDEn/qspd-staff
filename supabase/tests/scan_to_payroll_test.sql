-- Local SQL checks for 20261216000100_scan_to_payroll.sql (throw-away database only, never production).
-- Usage: psql -v ON_ERROR_STOP=1 -f scan_to_payroll_test.sql   (after all migrations; one transaction, rolled back)
-- All codes, names and times are synthetic.
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
set local check_function_bodies = off;
create or replace function pg_temp.as_user(p uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p::text, ''), false);
end $$;
create or replace function pg_temp.expect_error(p_sql text, p_like text) returns void language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected error like "%" but statement succeeded: %', p_like, p_sql;
exception when others then
  if sqlerrm like 'expected error%' then raise; end if;
  if sqlerrm not like '%' || p_like || '%' then
    raise exception 'expected error like "%" got "%" for %', p_like, sqlerrm, p_sql;
  end if;
end $$;
create or replace function pg_temp.eq(a anyelement, b anyelement, what text) returns void language plpgsql as $$
begin
  if a is distinct from b then raise exception 'FAIL %: got % expected %', what, a, b; end if;
  raise notice 'ok  %', what;
end $$;
create or replace function pg_temp.sha(p text) returns text language sql as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;
-- One attendance-report row as the browser sends it (synthetic).
create or replace function pg_temp.rep(p_row int, p_code text, p_date text, p_in text, p_out text,
  p_late int default null, p_ot numeric default null, p_absent boolean default false)
returns jsonb language sql as $$
  select jsonb_build_object('row', p_row, 'group', 'report_day', 'kind', 'report_day', 'code', p_code, 'date', p_date,
    'scheduled_in', '08:30', 'scheduled_out', '17:30', 'in_time', p_in, 'out_time', p_out, 'absent_flag', p_absent,
    'late_minutes', p_late::text, 'ot_count', p_ot::text,
    'raw', jsonb_build_array(p_code, 'Synthetic', p_date, '08:30', '17:30', p_in, p_out))
$$;
create or replace function pg_temp.imp(p_file text, p_rows jsonb, p_from date, p_to date)
returns jsonb language sql as $$
  select staff.import_scan_file('attendance_report', p_file || '.xlsx', pg_temp.sha(p_file), 1000, p_rows, null, p_from, p_to,
    '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, false)
$$;
create or replace function pg_temp.inp(p_code text) returns staff.payroll_inputs language sql as $$
  select i.* from staff.payroll_inputs i join emp e on e.id = i.employee_id
  join staff.pay_periods p on p.id = i.period_id
  where e.employee_code = p_code and p.name = 'T 26 Nov-10 Dec'
$$;
create or replace function pg_temp.issue(p_code text, p_issue text) returns boolean language sql as $$
  select exists (select 1 from staff.payroll_period_issues((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'))
                 where code = p_issue and employee_code is not distinct from p_code)
$$;

insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000b1'), ('00000000-0000-0000-0000-0000000000b2'),
  ('00000000-0000-0000-0000-0000000000b3');
insert into staff.employees (employee_code, full_name, role, user_id, can_payroll, hired_on) values
  ('98000001', 'HR Test', 'hr', '00000000-0000-0000-0000-0000000000b1', false, '2010-01-01'),
  ('98000002', 'Payroll Test', 'employee', '00000000-0000-0000-0000-0000000000b2', true, '2010-01-01'),
  ('98000003', 'Worker Test', 'employee', '00000000-0000-0000-0000-0000000000b3', false, '2010-01-01'),
  ('98000010', 'Daily A', 'employee', null, false, '2010-01-01'),
  ('98000011', 'Monthly B', 'employee', null, false, '2010-01-01'),
  ('98000012', 'Guard C', 'employee', null, false, '2010-01-01'),
  ('98000013', 'Joined 1 Dec', 'employee', null, false, '2015-12-01');
-- The payroll role cannot read the employee register; tests look codes up here.
create temp table emp as select id, employee_code from staff.employees;
grant select on emp to authenticated;
truncate staff.scan_import_conflicts, staff.scan_import_rows, staff.scan_import_batches;

-- Setup (as the owner; the payroll screen does the same through its own form): profiles + a draft period.
insert into staff.payroll_profiles (employee_id, pay_group, pay_basis, sso_mode, tax_mode)
select id, case when employee_code = '98000012' then 'security_guard' else 'general' end,
  case when employee_code = '98000010' then 'daily' when employee_code = '98000012' then 'manual' else 'monthly' end, 'none', 'none'
from staff.employees where employee_code in ('98000010', '98000011', '98000012', '98000013');
insert into staff.pay_rates (employee_id, effective_from, daily_wage, allowance_per_day, skill_per_day, source)
select id, '2010-01-01', 400, 40, 10, 'synthetic' from staff.employees where employee_code = '98000010';
insert into staff.pay_periods (name, period_type, start_date, end_date, pay_date)
values ('T 26 Nov-10 Dec', 'custom', '2015-11-26', '2015-12-10', '2015-12-16');
set role authenticated;

-- Holidays: HR may add; an employee may not; table is read-only directly.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b3');
select pg_temp.expect_error($$select staff.set_company_holiday('2015-12-05', 'X')$$, 'only HR or payroll');
select pg_temp.expect_error($$insert into staff.company_holidays (holiday_date, name) values ('2015-12-05', 'X')$$, 'permission denied');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select staff.set_company_holiday('2015-12-05', 'วันหยุดทดสอบ');
select staff.set_company_holiday('2015-12-10', 'ลบทีหลัง');
select staff.set_company_holiday('2015-12-10', null, true);
select pg_temp.eq((select count(*) from staff.company_holidays)::int, 1, 'holiday add + remove');

-- HR imports one synthetic report (26 Nov Thu .. 5 Dec Sat).
select pg_temp.eq((pg_temp.imp('f1', jsonb_build_array(
  pg_temp.rep(3, '98000010', '2015-11-26', '08:10', '18:30', null, 1),       -- worked + OT 1
  pg_temp.rep(4, '98000010', '2015-11-27', '08:40', '17:35', 10, null),       -- worked, late 10
  pg_temp.rep(5, '98000010', '2015-11-28', '08:00', null),                    -- in only
  pg_temp.rep(6, '98000010', '2015-11-29', '09:00', '12:30'),                 -- Sunday worked: 3 h (break 12:00-12:30 not counted)
  pg_temp.rep(7, '98000010', '2015-11-30', null, null, null, null, true),     -- ขาด=Y: no scan, NOT absent
  pg_temp.rep(8, '98000010', '2015-12-05', '08:00', '19:00', null, 1.5),      -- holiday worked: 8 h + 1.5 OT
  pg_temp.rep(9, '98000011', '2015-11-26', '08:20', '17:30'),
  pg_temp.rep(10, '98000011', '2015-11-27', '08:20', '18:00', null, 0.5),
  pg_temp.rep(11, '98000012', '2015-11-26', '07:00', '19:00', null, 1.5),     -- guard
  pg_temp.rep(12, '98000013', '2015-11-27', '08:00', '17:30'),                -- before hire date
  pg_temp.rep(13, '98000013', '2015-12-01', '08:00', '17:30')
), '2015-11-26', '2015-12-05')) ->> 'ok', 'true', 'import ok');

-- Proposals: only payroll may read.
select pg_temp.expect_error($$select * from staff.scan_payroll_proposals((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'))$$, 'only payroll');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
create temp table pr as select e.employee_code, t.proposal from staff.scan_payroll_proposals((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec')) t
  join emp e on e.id = t.employee_id;
select pg_temp.eq((select proposal ->> 'days_worked' from pr where employee_code = '98000010'), '2', 'daily: 2 worked days');
select pg_temp.eq((select (proposal ->> 'ot_hours')::numeric from pr where employee_code = '98000010'), 1::numeric, 'daily: OT = scanner count');
select pg_temp.eq((select (proposal ->> 'holiday_work_hours')::numeric from pr where employee_code = '98000010'), 11::numeric, 'daily: holiday hours 8 + Sunday 3 (12:00-12:30 is the unpaid break)');
select pg_temp.eq((select (proposal ->> 'holiday_ot_hours')::numeric from pr where employee_code = '98000010'), 1.5, 'daily: holiday OT');
select pg_temp.eq((select (proposal ->> 'in_only_days')::int from pr where employee_code = '98000010'), 1, 'daily: in-only pending');
select pg_temp.eq((select (proposal ->> 'late_minutes')::int from pr where employee_code = '98000010'), 10, 'daily: late shown');
-- 26 Nov..10 Dec has 15 days, 2 Sundays (29 Nov, 6 Dec), 1 holiday (5 Dec) -> 12 workdays; 2 worked, 1 in-only -> 9 no-scan.
select pg_temp.eq((select (proposal ->> 'no_scan_days')::int from pr where employee_code = '98000010'), 9, 'daily: no-scan days');
select pg_temp.eq((select proposal ->> 'days_worked' from pr where employee_code = '98000013'), '1', 'joined 1 Dec: day before hire ignored');

-- Apply.
select pg_temp.eq((select (staff.apply_scan_to_payroll((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec')) ->> 'created')::int), 3, 'apply creates 3 (guard skipped)');
select pg_temp.eq((pg_temp.inp('98000012')).id, null::uuid, 'guard has no automatic units');
select pg_temp.eq((pg_temp.inp('98000010')).days_worked, 2::numeric, 'daily filled days');
select pg_temp.eq((pg_temp.inp('98000010')).unpaid_days, 0::numeric, 'no-scan is not unpaid');
select pg_temp.eq((pg_temp.inp('98000010')).holiday_worked_days, 2::numeric, 'holiday + Sunday worked = 2 holiday days');
select pg_temp.eq((select count(*) from staff.day_statuses where employee_id in (select id from emp where employee_code like '980000%'))::int, 0, 'apply never writes day statuses');
select pg_temp.eq((select count(*) from staff.payroll_lines where employee_id in (select id from emp where employee_code like '980000%'))::int, 0, 'apply never writes money lines');

-- HR edits one figure, then a corrected file changes the scan; the edit is kept and reported.
select staff.save_payroll_employee((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'),
  (select id from emp where employee_code = '98000010'),
  jsonb_build_object('days_worked', 4, 'holiday_worked_days', 2, 'ot_hours', 1, 'holiday_work_hours', 11, 'holiday_ot_hours', 1.5, 'note', 'นับ 28 พ.ย. ตามใบลงเวลา'), '[]');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.eq((pg_temp.imp('f2', jsonb_build_array(
  pg_temp.rep(3, '98000011', '2015-12-01', '08:20', '17:30'),
  pg_temp.rep(4, '98000010', '2015-12-01', '08:00', '20:00', null, 2.5)
), '2015-12-01', '2015-12-01')) ->> 'ok', 'true', 'second import ok');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select pg_temp.eq(pg_temp.issue('98000011', 'scan_changed'), true, 'issue: scan changed after fill');
create temp table r2 as select staff.apply_scan_to_payroll((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec')) as r;
select pg_temp.eq((pg_temp.inp('98000010')).days_worked, 4::numeric, 'HR edit kept');
select pg_temp.eq((pg_temp.inp('98000010')).ot_hours, 3.5, 'untouched OT follows new scan');
select pg_temp.eq((pg_temp.inp('98000011')).days_worked, 3::numeric, 'monthly follows new scan');
select pg_temp.eq((select r -> 'kept_manual' -> 0 ->> 'field' from r2), 'days_worked', 'kept edit reported');
select pg_temp.eq(pg_temp.issue('98000011', 'scan_changed'), false, 'issue cleared after refill');
select pg_temp.eq((select count(*) from staff.payroll_period_events where action = 'scan_applied' and period_id = (select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'))::int, 2, 'fills logged');
reset role;
select pg_temp.eq((select count(*) >= 5 from staff.audit_log where table_name = 'payroll_inputs' and new_data ->> 'period_id' = (select id::text from staff.pay_periods where name = 'T 26 Nov-10 Dec')), true, 'unit changes audited');
set role authenticated;

-- Units changed after lines were saved -> open item until the person is saved again.
select staff.save_payroll_employee((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'),
  (select id from emp where employee_code = '98000011'),
  jsonb_build_object('days_worked', 3), jsonb_build_array(jsonb_build_object('item_code', 'OTHER_INCOME', 'source', 'manual',
    'amount', 100, 'note', 'ค่าทดสอบ', 'review_reason', 'ทดสอบยอด', 'evidence_ref', 'T-1')));
select pg_temp.eq(pg_temp.issue('98000011', 'units_after_lines'), false, 'no stale lines right after save');
-- Everything here runs in one transaction (one now()); make the saved lines look a minute older.
reset role;
update staff.payroll_lines set updated_at = updated_at - interval '1 minute';
set role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.eq((pg_temp.imp('f3', jsonb_build_array(pg_temp.rep(3, '98000011', '2015-12-02', '08:20', '17:30')),
  '2015-12-02', '2015-12-02')) ->> 'ok', 'true', 'third import ok');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select staff.apply_scan_to_payroll((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'),
  array[(select id from emp where employee_code = '98000011')]);
select pg_temp.eq(pg_temp.issue('98000011', 'units_after_lines'), true, 'issue: units changed after lines');

-- Days worked on holidays earn allowance/skill per day (user, 16 Dec 2026): R_DAY = rate × (days + holiday days).
select pg_temp.expect_error($$select staff.save_payroll_employee((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'),
  (select id from emp where employee_code = '98000010'), to_jsonb(pg_temp.inp('98000010')),
  jsonb_build_array(jsonb_build_object('item_code', 'ALLOWANCE', 'source', 'calc', 'formula_code', 'R_DAY', 'amount', 160)))$$, 'ไม่ตรงกับที่ระบบคำนวณ');
select staff.save_payroll_employee((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'),
  (select id from emp where employee_code = '98000010'), to_jsonb(pg_temp.inp('98000010')),
  jsonb_build_array(jsonb_build_object('item_code', 'ALLOWANCE', 'source', 'calc', 'formula_code', 'R_DAY', 'amount', 240)));
select pg_temp.eq((pg_temp.inp('98000010')).holiday_worked_days, 2::numeric, 'save keeps holiday days');
select pg_temp.eq((select amount from staff.payroll_lines where item_code = 'ALLOWANCE'
  and employee_id = (select id from emp where employee_code = '98000010')), 240::numeric, 'allowance 40 × (4 + 2)');

-- Mark days worked: only 'worked' on days with both scans, never over HR's own status.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
insert into staff.day_statuses (employee_id, work_date, status, leave_type)
select id, '2015-11-26', 'leave', 'ลาป่วย' from emp where employee_code = '98000010';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b2');
select staff.mark_scanned_days_worked((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'));
select pg_temp.eq((select status from staff.day_statuses s join emp e on e.id = s.employee_id
  where e.employee_code = '98000010' and work_date = '2015-11-26'), 'leave', 'HR status not replaced');
select pg_temp.eq((select count(*) from staff.day_statuses where status <> 'worked' and status <> 'leave' and employee_id in (select id from emp where employee_code like '980000%'))::int, 0, 'never writes absent');
select pg_temp.eq((select count(*) from staff.day_statuses s join emp e on e.id = s.employee_id
  where e.employee_code = '98000010' and work_date = '2015-11-28')::int, 0, 'in-only day not marked');
select pg_temp.eq((select count(*) from staff.day_statuses s join emp e on e.id = s.employee_id
  where e.employee_code = '98000012')::int, 0, 'guard days not marked');

-- Locked once the period leaves draft.
reset role;
update staff.pay_periods set payroll_status = 'reviewed' where name = 'T 26 Nov-10 Dec';
set role authenticated;
select pg_temp.expect_error($$select staff.apply_scan_to_payroll((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'))$$, 'ไม่ใช่ร่าง');
select pg_temp.expect_error($$select staff.mark_scanned_days_worked((select id from staff.pay_periods where name = 'T 26 Nov-10 Dec'))$$, 'ไม่ใช่ร่าง');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.expect_error($$select staff.set_company_holiday('2015-12-01', 'Y')$$, 'แก้วันหยุดไม่ได้');

reset role;
rollback;
\echo ALL SCAN TO PAYROLL SQL CHECKS PASSED
