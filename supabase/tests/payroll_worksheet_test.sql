-- Local SQL checks for 20261212000100_payroll_worksheet.sql (run on a throw-away database, never on production).
-- Usage: psql -v ON_ERROR_STOP=1 -f payroll_worksheet_test.sql   (after all migrations; runs in one transaction, rolled back)
\set QUIET on
\pset tuples_only on
\pset format unaligned
begin;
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

-- People -------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-00000000000a'), ('00000000-0000-0000-0000-00000000000b'),
  ('00000000-0000-0000-0000-00000000000c'), ('00000000-0000-0000-0000-00000000000d');
insert into staff.employees (employee_code, full_name, role, user_id, can_payroll, hired_on) values
  ('ADM', 'Admin', 'admin', '00000000-0000-0000-0000-00000000000a', false, '2020-01-01'),
  ('PAY', 'Payroll', 'employee', '00000000-0000-0000-0000-00000000000b', true, '2020-01-01'),
  ('HR1', 'HR', 'hr', '00000000-0000-0000-0000-00000000000c', false, '2020-01-01'),
  ('E01', 'Monthly', 'employee', '00000000-0000-0000-0000-00000000000d', false, '2020-01-01'),
  ('E02', 'Daily', 'employee', null, false, '2020-01-01'),
  ('G01', 'Guard', 'employee', null, false, '2020-01-01'),
  ('E03', 'New mid-round', 'employee', null, false, '2026-11-01');

create temp table ids as select
  (select id from staff.employees where employee_code = 'E01') as e1,
  (select id from staff.employees where employee_code = 'E02') as e2,
  (select id from staff.employees where employee_code = 'G01') as g1,
  (select id from staff.employees where employee_code = 'E03') as e3;
grant select on ids to authenticated;
set role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-00000000000d');
select pg_temp.eq((select count(*) from staff.payroll_lines)::int, 0, 'employee sees no payroll lines');
select pg_temp.expect_error($$select staff.save_payroll_employee(gen_random_uuid(), gen_random_uuid(), '{}', '[]')$$, 'only payroll');
select pg_temp.expect_error($$select staff.set_formula_status('W3', 'enabled', 'test enable')$$, '');

select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');   -- payroll user
insert into staff.payroll_profiles (employee_id, pay_group, pay_basis, sso_mode, tax_mode, diligence_mode, payment_method)
select e, 'general', case when e = e1 then 'monthly' else 'daily' end, 'deduct', 'manual', 'eligible', 'transfer'
from ids, unnest(array[e1, e2, e3]) e;
insert into staff.payroll_profiles (employee_id, pay_group, pay_basis, sso_mode, tax_mode)
select g1, 'security_guard', 'manual', 'none', 'none' from ids;
select pg_temp.expect_error($$update staff.payroll_profiles set diligence_mode = 'eligible'
  where employee_id = (select g1 from ids)$$, 'check constraint');
insert into staff.pay_rates (employee_id, effective_from, monthly_salary, allowance_per_day, skill_per_day, extras_total_w, source)
select e1, '2026-01-01', 30000, 50, 20, 70, 'ฐานเงินเดือน 2569' from ids;
select pg_temp.expect_error($$insert into staff.pay_rates (employee_id, effective_from, daily_wage, allowance_per_day, extras_total_w)
  select e2, '2026-01-01', 400, 50, 99 from ids$$, 'check constraint');

insert into staff.pay_periods (name, period_type, start_date, end_date, pay_date)
values ('WEEK2 11-25 พ.ย. 2569', 'custom', '2026-11-11', '2026-11-25', '2026-12-01'),
       ('WEEK1 26 พ.ย.-10 ธ.ค. 2569', 'custom', '2026-11-26', '2026-12-10', '2026-12-16'),
       ('WEEK1 26 ต.ค.-10 พ.ย. 2569', 'custom', '2026-10-26', '2026-11-10', '2026-11-16');
create temp table ids2 as select
  (select id from staff.pay_periods where start_date = '2026-11-11' and name = 'WEEK2 11-25 พ.ย. 2569') as p2,
  (select id from staff.pay_periods where start_date = '2026-11-26' and name = 'WEEK1 26 พ.ย.-10 ธ.ค. 2569') as p3,
  (select id from staff.pay_periods where start_date = '2026-10-26' and name = 'WEEK1 26 ต.ค.-10 พ.ย. 2569') as p1;
reset role;
alter table ids add column p2 uuid, add column p3 uuid, add column p1 uuid;
update ids set p2 = (select p2 from ids2), p3 = (select p3 from ids2), p1 = (select p1 from ids2);
set role authenticated;

-- Formula gates ---------------------------------------------------------------------
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"OT_WORKDAY","source":"calc","formula_code":"O1","quantity":2,"rate":187.5,"amount":375}]')$$,
  (select p2 from ids), (select e1 from ids)), 'ยังไม่เปิดใช้');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W1","amount":15000}]')$$,
  (select p2 from ids), (select g1 from ids)), 'รปภ.');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"OTHER_INCOME","source":"manual","amount":100}]')$$, (select p2 from ids), (select e1 from ids)), 'ต้องระบุเหตุผล');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"WAGE_MONTHLY","source":"manual","amount":15000.005}]')$$, (select p2 from ids), (select e1 from ids)), 'ไม่ถูกต้อง');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"GUARD_PAY","source":"manual","amount":7500}]')$$, (select p2 from ids), (select g1 from ids)), 'เหตุผลการตรวจ');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"GUARD_PAY","source":"manual","amount":7500,"review_reason":"ตรวจแล้วครับ"}]')$$, (select p2 from ids), (select g1 from ids)), 'หลักฐาน');
select pg_temp.eq((staff.save_payroll_employee((select p2 from ids), (select g1 from ids), '{"note":"ยอดตรวจแล้ว"}',
  '[{"item_code":"GUARD_PAY","source":"manual","amount":7500,"suggested_amount":7400,"review_reason":"ตรวจกับใบลงเวลา รปภ. เดือน พ.ย.","evidence_ref":"ใบลงเวลา รปภ. 11-25 พ.ย. แผ่นที่ 1"}]') ->> 'net')::numeric, 7500::numeric, 'guard manual verified amount');
select pg_temp.eq((select suggested_amount || '/' || amount || ' ' || evidence_ref || ' ' || (reviewed_by is not null and reviewed_at is not null)
  from staff.payroll_lines where period_id = (select p2 from ids) and employee_id = (select g1 from ids)),
  '7400.00/7500.00 ใบลงเวลา รปภ. 11-25 พ.ย. แผ่นที่ 1 true', 'suggested kept apart from approved; reviewer, time, evidence stored');

-- Server-side check of calc lines and register-only items (review of c2f789e)
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"DILIGENCE","source":"calc","formula_code":"DILIGENCE","amount":1000}]')$$, (select p2 from ids), (select e1 from ids)), 'ต้องดึงจากทะเบียน');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"DILIGENCE","source":"manual","amount":1000,"review_reason":"ใส่เองเพื่อทดสอบ","evidence_ref":"x1"}]')$$, (select p2 from ids), (select e1 from ids)), 'ต้องดึงจากทะเบียน');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W1","quantity":0.5,"rate":30000,"amount":16000}]')$$, (select p2 from ids), (select e1 from ids)), 'ไม่ตรงกับที่ระบบคำนวณ');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{"days_worked":10}',
  '[{"item_code":"ALLOWANCE","source":"calc","formula_code":"R_DAY","quantity":13,"rate":50,"amount":650}]')$$, (select p2 from ids), (select e1 from ids)), 'ระบบได้ 500');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W1","amount":15000}]')$$, (select p2 from ids), (select e2 from ids)), 'ยังไม่มีอัตรา');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{"unpaid_leave_hours":4}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W1","amount":15000}]')$$, (select p2 from ids), (select e1 from ids)), 'ใช้ W2');

-- Loans / advances --------------------------------------------------------------------
insert into staff.loans (contract_no, employee_id, principal, installment_amount, installments, consent_note, approved_on)
select 'L-001', e1, 3000, 1000, 3, 'หนังสือยินยอมหักเงินลงวันที่ 1 พ.ย. 2569', '2026-11-01' from ids;
select pg_temp.eq(staff.debt_balance('loan', (select id from staff.loans where contract_no = 'L-001')), 3000::numeric, 'loan issue ledger');
select pg_temp.expect_error($$update staff.loans set principal = 1 where contract_no = 'L-001'$$, '');

-- Diligence: opening streak 0 at Sep 2026, rounds Oct 2026 .. Apr 2027 -------------------
insert into staff.diligence_openings (employee_id, streak, as_of_round, note) select e1, 0, '2026-09-01', 'ยอดยกมาจากไฟล์เดิม' from ids;
reset role;
insert into staff.day_statuses (employee_id, work_date, status)
select (select e1 from ids), d::date, 'worked' from generate_series('2026-09-26'::date, '2027-04-25', '1 day') d
where extract(dow from d) <> 0;
-- Feb 2027 round: absent on 3 Feb (period 1). E02 left without any statuses -> pending.
update staff.day_statuses set status = 'absent' where work_date = '2027-02-03' and employee_id = (select e1 from ids);
-- forgot_scan never disqualifies; leave doesn't either.
update staff.day_statuses set status = 'forgot_scan' where work_date = '2026-10-05' and employee_id = (select e1 from ids);
update staff.day_statuses set status = 'leave', leave_type = 'ลาป่วย' where work_date = '2026-10-06' and employee_id = (select e1 from ids);
set role authenticated;
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');

create temp table seq as
select (staff.evaluate_diligence((select e1 from ids), m::date)).*
from generate_series('2026-10-01'::date, '2027-04-01', '1 month') m;
select pg_temp.eq((select string_agg(coalesce(amount::int::text, '-'), ',' order by round_month) from seq),
  '500,750,1000,1000,0,500,750', 'diligence tiers 500>750>1000>1000>absent 0>500>750 (crosses year)');
select pg_temp.eq((select string_agg(streak_after::text, ',' order by round_month) from seq), '1,2,3,4,0,1,2', 'streaks');
select pg_temp.eq((select period1_status || '/' || period2_status from seq where round_month = '2027-02-01'), 'absent/pass', 'absent in period 1');
select pg_temp.eq((select string_agg(x ->> 'from', ',') from seq, jsonb_array_elements(reasons) x
  where round_month = '2027-01-01' and x ? 'from'), '2026-12-26,2027-01-11', 'Jan 2027 round starts 26 Dec 2026');

-- absent in period 2 (Mar 2027 re-evaluated) -> fail, next round flagged for review
reset role;
update staff.day_statuses set status = 'absent' where work_date = '2027-03-20' and employee_id = (select e1 from ids);
set role authenticated;
select pg_temp.eq((staff.evaluate_diligence((select e1 from ids), '2027-03-01')).amount, 0::numeric, 'absent in period 2 -> 0');
select pg_temp.eq((select needs_review from staff.diligence_results where employee_id = (select e1 from ids)
  and round_month = '2027-04-01' and status = 'current'), true, 'next round flagged after retro edit');
select pg_temp.eq((staff.evaluate_diligence((select e1 from ids), '2027-04-01')).amount, 500::numeric, 'next round restarts at 500');
select pg_temp.eq((select count(*) from staff.diligence_results where employee_id = (select e1 from ids)
  and round_month = '2027-03-01')::int, 2, 'retro edit keeps history (superseded row)');
-- same result again -> no new row
select staff.evaluate_diligence((select e1 from ids), '2027-03-01');
select pg_temp.eq((select count(*) from staff.diligence_results where employee_id = (select e1 from ids)
  and round_month = '2027-03-01')::int, 2, 'no duplicate row when nothing changed');

-- pending data -> "รอตรวจสิทธิ" (no cut, no reset); mid-round starter -> needs decision
select pg_temp.eq((staff.evaluate_diligence((select e2 from ids), '2026-11-01')).result, 'pending', 'missing attendance -> pending');
select pg_temp.eq((staff.evaluate_diligence((select e2 from ids), '2026-11-01')).amount, null::numeric, 'pending has no amount');
select pg_temp.eq((staff.evaluate_diligence((select e3 from ids), '2026-11-01')).result, 'needs_decision', 'mid-round start -> needs decision');
select pg_temp.expect_error(format($$select staff.evaluate_diligence(%L, '2026-11-01')$$, (select g1 from ids)), 'รปภ.');

-- Diligence paid once, only in the period ending the 25th of the round month
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  jsonb_build_array(jsonb_build_object('item_code','DILIGENCE','source','register','amount',750,'register_id',%L)))$$,
  (select p3 from ids), (select e1 from ids),
  (select id from staff.diligence_results where employee_id = (select e1 from ids) and round_month = '2026-11-01' and status = 'current')),
  'จ่ายได้เฉพาะงวด');

-- Full period for E01 ---------------------------------------------------------------
select staff.save_payroll_employee((select p2 from ids), (select e1 from ids),
  '{"days_worked":13,"attendance_checked":true}',
  jsonb_build_array(
    jsonb_build_object('item_code','WAGE_MONTHLY','source','calc','formula_code','W1','quantity',0.5,'rate',30000,'amount',15000),
    jsonb_build_object('item_code','ALLOWANCE','source','calc','formula_code','R_DAY','quantity',13,'rate',50,'amount',650),
    jsonb_build_object('item_code','DILIGENCE','source','register','amount',750,'register_id',
      (select id from staff.diligence_results where employee_id = (select e1 from ids) and round_month = '2026-11-01' and status = 'current')),
    jsonb_build_object('item_code','SSO','source','manual','amount',750,'suggested_amount',750,'suggested_formula','S2',
      'review_reason','บัญชีตรวจยอดเดือน พ.ย. รวม 875','evidence_ref','ไฟล์ 11-69.xlsx แถว E01'),
    jsonb_build_object('item_code','LOAN','source','register','amount',1000,'register_id',(select id from staff.loans where contract_no = 'L-001'))));
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  jsonb_build_array(jsonb_build_object('item_code','LOAN','source','register','amount',2500,'register_id',%L)))$$,
  (select p3 from ids), (select e1 from ids), (select id from staff.loans where contract_no = 'L-001')), 'เกินยอดคงเหลือ');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  '[{"item_code":"FUND_EMPLOYEE","source":"manual","amount":10}]')$$, (select p3 from ids), (select e1 from ids)), 'กองทุน');

-- A cash repayment may not eat into an amount already reserved on an unpaid payroll line
select pg_temp.expect_error($$select staff.record_debt_entry('loan', (select id from staff.loans where contract_no = 'L-001'),
  'cash_repayment', 2500, 'คืนเงินสด')$$, 'ยอดที่จองหัก');

-- Review is BLOCKED while anything required is open (company report month, attendance check of the guard)
select pg_temp.eq((select string_agg(code || coalesce(':' || employee_code, ''), ',' order by sort, employee_code)
  from staff.payroll_period_issues((select p2 from ids))), 'report_month,attendance:G01', 'open items listed for the period');
select pg_temp.expect_error(format($$select staff.set_payroll_status(%L, 'reviewed')$$, (select p2 from ids)), 'เดือนรายงาน');
-- Company reporting month: 26 Oct-10 Nov + 11-25 Nov = November; report to accountant by 5 Dec.
select pg_temp.eq((select company_report_month from staff.pay_periods where id = (select p2 from ids)), '2026-11-01'::date, 'WEEK2 11-25 Nov -> company month November (paid 1 Dec)');
select pg_temp.eq((select company_report_month from staff.pay_periods where id = (select p1 from ids)), '2026-11-01'::date, 'WEEK1 26 Oct-10 Nov -> company month November');
select pg_temp.eq((select company_report_month from staff.pay_periods where id = (select p3 from ids)), '2026-12-01'::date, 'WEEK1 26 Nov-10 Dec -> company month December (crosses month)');
select pg_temp.eq((select company_report_due from staff.pay_periods where id = (select p2 from ids)), '2026-12-05'::date, 'report to accountant by the 5th');
-- Statutory SSO month is NOT copied from the company month
select pg_temp.eq((select count(*) from staff.pay_periods where statutory_sso_month is not null or statutory_remit_due is not null
  and id in (select unnest(array[p1, p2, p3]) from ids))::int, 0, 'statutory SSO month empty until the accountant confirms');
select pg_temp.eq((select pay_date from staff.pay_periods where id = (select p2 from ids)), '2026-12-01'::date, 'pay date kept separately');
select pg_temp.expect_error(format($$select staff.set_company_report_month(%L, '2026-12-01', true)$$, (select p2 from ids)), 'ตามรอบที่บริษัทยืนยัน');
select staff.set_company_report_month((select p2 from ids), '2026-11-01', true);
select pg_temp.expect_error(format($$select staff.set_payroll_status(%L, 'reviewed')$$, (select p2 from ids)), 'G01: ยังไม่ยืนยันว่าตรวจวันทำงาน');
select staff.save_payroll_employee((select p2 from ids), (select g1 from ids), '{"attendance_checked":true}',
  '[{"item_code":"GUARD_PAY","source":"manual","amount":7500,"suggested_amount":7400,"review_reason":"ตรวจกับใบลงเวลา รปภ. เดือน พ.ย.","evidence_ref":"ใบลงเวลา รปภ. 11-25 พ.ย. แผ่นที่ 1"}]');
select pg_temp.eq((select count(*) from staff.payroll_period_issues((select p2 from ids)))::int, 0, 'no open items -> may be marked reviewed');
select staff.set_payroll_status((select p2 from ids), 'reviewed');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}', '[]')$$, (select p2 from ids), (select e1 from ids)), 'ไม่ใช่ร่าง');
select pg_temp.eq((staff.close_payroll_period((select p2 from ids))) ->> 'ok', 'true', 'close -> slip drafts via import_payslips');
select pg_temp.eq((select net_pay from staff.payslip_drafts where period_id = (select p2 from ids) and employee_id = (select e1 from ids)),
  14650::numeric, 'draft net = 15000+650+750-750-1000');
select pg_temp.eq((select note from staff.payslip_drafts where period_id = (select p2 from ids) and employee_id = (select g1 from ids)),
  'รอตรวจสูตรเฉพาะ รปภ. (ยอดที่ตรวจแล้ว)', 'guard slip label');
select pg_temp.eq((select note from staff.payslip_drafts where period_id = (select p2 from ids) and employee_id = (select e1 from ids)),
  'เบี้ยขยันรอบ 26 ต.ค. 2569–25 พ.ย. 2569 จ่าย 1 ธ.ค. 2569', 'slip shows diligence round and actual pay date');
select pg_temp.eq((select count(*) from staff.payslips where period_id = (select p2 from ids))::int, 0, 'nothing published by closing');

-- Payment: debts cut only now; no double pay; reversal restores
select pg_temp.eq(staff.debt_balance('loan', (select id from staff.loans where contract_no = 'L-001')), 3000::numeric, 'no cut before payment');
select pg_temp.expect_error(format($$select staff.confirm_payroll_payment(%L, %L, 14650.5, 'transfer', 'x', '2026-12-01')$$,
  (select p2 from ids), (select e1 from ids)), 'ส่วนต่าง');
select staff.confirm_payroll_payment((select p2 from ids), (select e1 from ids), 14650, 'transfer', 'KBANK-1', '2026-12-01');
select pg_temp.eq(staff.debt_balance('loan', (select id from staff.loans where contract_no = 'L-001')), 2000::numeric, 'loan cut on payment');
select pg_temp.eq((select paid_installments from staff.loan_status where contract_no = 'L-001')::int, 1, 'paid installments');
select pg_temp.expect_error(format($$select staff.confirm_payroll_payment(%L, %L, 14650, 'transfer', 'x', '2026-12-01')$$,
  (select p2 from ids), (select e1 from ids)), 'ห้ามจ่ายซ้ำ');
select pg_temp.expect_error(format($$select staff.set_payroll_status(%L, 'draft', 'แก้ยอดผิด')$$, (select p2 from ids)), 'ยืนยันจ่ายแล้ว');
select staff.reverse_payroll_payment((select id from staff.payroll_payments where period_id = (select p2 from ids)), 'โอนผิดบัญชี');
select pg_temp.eq(staff.debt_balance('loan', (select id from staff.loans where contract_no = 'L-001')), 3000::numeric, 'reversal restores balance');
select pg_temp.eq((select count(*) from staff.debt_ledger where entry = 'reversal' and employee_id = (select e1 from ids))::int, 1, 'reversal entry, history kept');
select staff.confirm_payroll_payment((select p2 from ids), (select e1 from ids), 14650, 'transfer', 'KBANK-2', '2026-12-01');
select staff.confirm_payroll_payment((select p2 from ids), (select g1 from ids), 7500, 'cash', null, '2026-12-01');
select pg_temp.eq((select payroll_status from staff.pay_periods where id = (select p2 from ids)), 'paid', 'period paid when all paid');

-- Diligence: retro change after the paying period is closed -> new row needs review, closed period untouched
reset role;
update staff.day_statuses set status = 'absent' where work_date = '2026-11-12' and employee_id = (select e1 from ids);
set role authenticated;
select pg_temp.eq((staff.evaluate_diligence((select e1 from ids), '2026-11-01')).needs_review, true, 'retro change on paid round flagged');
select pg_temp.eq((select sum(amount) from staff.payroll_lines where period_id = (select p2 from ids) and item_code = 'DILIGENCE'),
  750::numeric, 'closed period not auto-changed');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{}',
  jsonb_build_array(jsonb_build_object('item_code','DILIGENCE','source','register','amount',0,'register_id',%L)))$$,
  (select p3 from ids), (select e1 from ids),
  (select id from staff.diligence_results where employee_id = (select e1 from ids) and round_month = '2026-11-01' and status = 'current')), '');

-- SSO context for the next period of the same SSO month
select staff.set_company_report_month((select p1 from ids), '2026-11-01', true);
select pg_temp.eq((select prev_sso from staff.payroll_sso_context((select p1 from ids)) where employee_id = (select e1 from ids)),
  750::numeric, 'SSO already deducted in the same SSO month');

-- YTD by pay date
select pg_temp.eq((select income from staff.payroll_ytd where employee_id = (select e1 from ids) and tax_year = 2026),
  16400::numeric, 'YTD income from confirmed payment');

-- Legacy import: preview, confirm, same file again, duplicate rows, paid-period overlap
select pg_temp.eq((staff.import_legacy('payroll_history', '[{"row":2,"employee_code":"E02","start_date":"2026-10-26","end_date":"2026-11-10","pay_date":"2026-11-16","sso_month":"2026-11-01","gross_income":"6,000","sso":"300","net_pay":"5700"},
  {"row":3,"employee_code":"E02","start_date":"2026-10-11","end_date":"2026-10-25","pay_date":"2026-11-01","gross_income":"6000","sso":"300","net_pay":"5600"}]',
  'old.xlsx', repeat('b', 64), true) -> 'errors' -> 0 ->> 'row'), '3', 'history preview catches net mismatch');
select pg_temp.eq((staff.import_legacy('payroll_history', '[{"row":2,"employee_code":"E02","start_date":"2026-10-26","end_date":"2026-11-10","pay_date":"2026-11-16","sso_month":"2026-11-01","gross_income":"6,000","sso":"300","net_pay":"5700"}]',
  'old.xlsx', repeat('b', 64), false) -> 'summary' ->> 'new'), '1', 'history imported as-is');
select pg_temp.eq((staff.import_legacy('payroll_history', '[{"row":2,"employee_code":"E02"}]', 'old.xlsx', repeat('b', 64), true) ->> 'ok'),
  'false', 'same file refused');
select pg_temp.eq((staff.import_legacy('payroll_history', '[{"row":2,"employee_code":"E02","start_date":"2026-10-26","end_date":"2026-11-10","pay_date":"2026-11-16","gross_income":"6000","sso":"300","net_pay":"5700"}]',
  'old2.xlsx', repeat('c', 64), true) -> 'summary' ->> 'duplicates'), '1', 'duplicate period skipped');
select pg_temp.eq((staff.import_legacy('payroll_history', '[{"row":2,"employee_code":"E01","start_date":"2026-11-11","end_date":"2026-11-25","pay_date":"2026-12-01","gross_income":"16400","sso":"750","net_pay":"15650"}]',
  'old3.xlsx', repeat('d', 64), true) ->> 'ok'), 'false', 'history overlapping a paid system period refused');
select pg_temp.eq((select sso from staff.payroll_ytd where employee_id = (select e2 from ids) and tax_year = 2026), 300::numeric, 'history in YTD once');

-- SSO month report: period 1 + period 2 + month total, no double deduction
select staff.save_payroll_employee((select p1 from ids), (select e1 from ids), '{"days_worked":12}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W1","amount":15000},{"item_code":"SSO","source":"manual","amount":125,"review_reason":"บัญชีตรวจยอดเดือน พ.ย.","evidence_ref":"11-69.xlsx"}]');
select pg_temp.eq((select string_agg(period_no || ':' || sso_base || '/' || sso, ' ' order by period_no) from staff.sso_period_report
  where employee_id = (select e1 from ids) and company_report_month = '2026-11-01'), '1:15000.00/125.00 2:15650.00/750.00', 'SSO month: period 1 and period 2');
select pg_temp.eq((select sum(sso) from staff.sso_period_report where employee_id = (select e1 from ids) and company_report_month = '2026-11-01'),
  875::numeric, 'SSO month total = 875 (ceiling, not a target)');
select pg_temp.eq((select prev_sso from staff.payroll_sso_context((select p1 from ids)) where employee_id = (select e1 from ids)),
  750::numeric, 'period 1 sees what period 2 of the same SSO month deducted');

-- (CI runs this after the integration tests on the same database: keep other test periods out of this month)
reset role;
update staff.pay_periods set company_report_month = null, company_report_month_confirmed = false
where company_report_month = '2026-11-01' and id not in (select unnest(array[p1, p2, p3]) from ids);
set role authenticated;
-- Filing report of a company month is BLOCKED until the accountant confirms the statutory month of every period
select pg_temp.expect_error($$select staff.confirm_sso_filing('2026-11-01', 'ส่งบัญชีแล้ว')$$, 'ยังไม่ยืนยันเดือนนำส่ง');
select pg_temp.expect_error(format($$select staff.set_statutory_sso_month(%L, '2026-12-01', '')$$, (select p2 from ids)), 'บัญชียืนยัน');
select staff.set_statutory_sso_month((select p2 from ids), '2026-12-01', 'บัญชี (คุณบี) ยืนยันทางไลน์ 12 ธ.ค. 2569');
select pg_temp.eq((select statutory_sso_month::text || ' ' || statutory_remit_due::text || ' ' || company_report_month::text
  from staff.pay_periods where id = (select p2 from ids)), '2026-12-01 2027-01-15 2026-11-01',
  'statutory month (pay-date month here) stored apart from the company month');
select pg_temp.expect_error($$select staff.confirm_sso_filing('2026-11-01', 'ส่งบัญชีแล้ว')$$, 'WEEK1 26 ต.ค.');
select staff.set_statutory_sso_month((select p1 from ids), '2026-11-01', 'บัญชี (คุณบี) ยืนยันทางไลน์ 12 ธ.ค. 2569');
select pg_temp.expect_error($$select staff.confirm_sso_filing('2026-11-01', 'ส่งบัญชีแล้ว')$$, 'ยังไม่ปิด');
select pg_temp.eq((select string_agg(distinct statutory_sso_month::text, ',') from staff.sso_period_report
  where employee_id = (select e1 from ids) and company_report_month = '2026-11-01'), '2026-11-01,2026-12-01',
  'report shows both months side by side');

-- Welfare fund: rates per ministerial regulation 2569, off until confirmed; deduction month = pay-date month
select pg_temp.eq((select string_agg(effective_from || '=' || employee_rate || '/' || employer_rate, ' ' order by effective_from)
  from staff.fund_settings), '2027-01-01=0.0025/0.0025 2032-01-01=0.0050/0.0050', 'fund rates 0.25% to 2031, 0.50% from 2032');
select pg_temp.eq((select count(*) from staff.fund_settings where enabled)::int, 0, 'fund deduction off');
select pg_temp.eq((select deduction_month::text || ' ' || remit_due::text from staff.fund_period_report
  where period_id = (select p2 from ids) and employee_id = (select e1 from ids)), '2026-12-01 2027-01-15',
  'fund month follows pay date (1 Dec), not the SSO month (Nov); remit by the 15th of next month');
select pg_temp.eq((select fund_base from staff.fund_period_report where period_id = (select p2 from ids) and employee_id = (select e1 from ids)),
  15650::numeric, 'fund base = wage + allowance (+ skill); diligence pending, not included');
insert into staff.fund_remittances (deduction_month, employee_total, employer_total) values ('2027-01-01', 0, 0);
select pg_temp.eq((select due_date from staff.fund_remittances where deduction_month = '2027-01-01'), '2027-02-15'::date, 'January 2027 deductions due 15 Feb 2027');
select pg_temp.expect_error($$update staff.fund_remittances set remitted_on = '2027-02-10' where deduction_month = '2027-01-01'$$, 'check constraint');
update staff.fund_remittances set remitted_on = '2027-02-10', reference = 'กสล-001' where deduction_month = '2027-01-01';

-- HR (not payroll) can mark day statuses but cannot read pay
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.eq((select count(*) from staff.payroll_lines)::int, 0, 'HR sees no payroll lines');
select pg_temp.eq((select count(*) > 0 from staff.day_statuses), true, 'HR reads day statuses');
select pg_temp.expect_error($$select staff.evaluate_diligence(gen_random_uuid(), '2026-11-01')$$, 'only payroll');

-- Admin enables a formula only with a note
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect_error($$select staff.set_formula_status('O1', 'enabled', '')$$, '');
select pg_temp.eq((staff.set_formula_status('O1', 'enabled', 'บัญชียืนยัน 12 ธ.ค.')).status, 'enabled', 'admin enables with note');

-- W2 unpaid-leave policy: needs a start date, then only applies from that date
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{"unpaid_leave_hours":8}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W2","amount":14500}]')$$, (select p1 from ids), (select e1 from ids)), 'W2');
select pg_temp.expect_error($$select staff.set_formula_status('W2', 'enabled', 'ผู้ใช้ยืนยัน 12 ธ.ค. 2569')$$, 'วันเริ่มใช้');
select staff.set_formula_status('W2', 'enabled', 'ผู้ใช้ยืนยัน 12 ธ.ค. 2569', '2026-12-01');
select pg_temp.expect_error(format($$select staff.save_payroll_employee(%L, %L, '{"unpaid_leave_hours":8}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W2","amount":14500}]')$$, (select p1 from ids), (select e1 from ids)), 'ยังไม่มีผล');
select pg_temp.eq((staff.save_payroll_employee((select p3 from ids), (select e1 from ids), '{"unpaid_leave_hours":12}',
  '[{"item_code":"WAGE_MONTHLY","source":"calc","formula_code":"W2","quantity":12,"rate":125,"amount":13500}]') ->> 'income')::numeric,
  13500::numeric, 'W2 from its start date: 15000 - 30000/30/8 x 12 h');
select pg_temp.eq((select unpaid_leave_hours from staff.payroll_inputs where period_id = (select p3 from ids) and employee_id = (select e1 from ids)),
  12::numeric, 'unpaid leave stored in real hours');
reset role;
rollback;
\echo ALL PAYROLL SQL CHECKS PASSED
