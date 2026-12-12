#!/usr/bin/env bash
# Concurrency checks for debt reservations (run on a throw-away database only, never on production).
# Two real sessions: A reserves/cuts and holds its transaction open; B starts meanwhile on the SAME debt.
# With the per-debt lock B waits for A, then sees A's committed result and is refused.
# Usage: DB_URL=postgresql://... bash payroll_concurrency_test.sh   (or PSQL_ARGS for socket connections)
set -euo pipefail
DB_URL=${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}
P() { psql "$DB_URL" ${PSQL_ARGS:-} -v ON_ERROR_STOP=1 -qAt "$@"; }
RUN=cc$(date +%s%N | tail -c 7)
PAY=$(cat /proc/sys/kernel/random/uuid)

# Committed setup with unique codes/months so other test files are not affected.
P <<SQL
insert into auth.users (id) values ('$PAY');
insert into staff.employees (employee_code, full_name, role, user_id, can_payroll, hired_on)
values ('P$RUN', 'Payroll $RUN', 'employee', '$PAY', true, '2020-01-01'), ('E$RUN', 'Emp $RUN', 'employee', null, false, '2020-01-01');
insert into staff.payroll_profiles (employee_id, pay_group, pay_basis, sso_mode, tax_mode)
select id, 'general', 'monthly', 'none', 'none' from staff.employees where employee_code = 'E$RUN';
select set_config('request.jwt.claim.sub', '$PAY', false) \g /dev/null
insert into staff.loans (contract_no, employee_id, principal, installment_amount, installments, consent_note, approved_on)
select c, id, 1000, 1000, 1, 'หนังสือยินยอม (ทดสอบ)', '2031-03-01' from staff.employees, unnest(array['L1-$RUN', 'L2-$RUN']) c
where employee_code = 'E$RUN';
set role authenticated;
insert into staff.pay_periods (name, period_type, start_date, end_date, pay_date) values
  ('A $RUN', 'custom', '2031-03-11', '2031-03-25', '2031-04-01'), ('B $RUN', 'custom', '2031-03-26', '2031-04-10', '2031-04-16');
SQL

session() {   # $1 = SQL to run as the payroll user
  P <<SQL
select set_config('request.jwt.claim.sub', '$PAY', false) \g /dev/null
set role authenticated;
begin;
$1
commit;
SQL
}
id() { P -c "select id from staff.$1 where $2"; }
EMP=$(id employees "employee_code = 'E$RUN'")
PA=$(id pay_periods "name = 'A $RUN'"); PB=$(id pay_periods "name = 'B $RUN'")
L1=$(id loans "contract_no = 'L1-$RUN'"); L2=$(id loans "contract_no = 'L2-$RUN'")
line() { echo "[{\"item_code\":\"LOAN\",\"source\":\"register\",\"amount\":1000,\"register_id\":\"$1\"}]"; }

# 1. Two periods reserve the whole balance of the same loan at the same time -> exactly one succeeds.
session "select staff.save_payroll_employee('$PA', '$EMP', '{}', '$(line "$L1")'); select pg_sleep(3);" > /tmp/cc_a1.log 2>&1 &
A=$!
sleep 1
if session "select staff.save_payroll_employee('$PB', '$EMP', '{}', '$(line "$L1")');" > /tmp/cc_b1.log 2>&1; then
  echo "FAIL 1: second concurrent reservation of the same loan was accepted"; exit 1
fi
wait $A || { cat /tmp/cc_a1.log; echo "FAIL 1: first reservation failed"; exit 1; }
grep -q 'เกินยอดคงเหลือ' /tmp/cc_b1.log || { cat /tmp/cc_b1.log; echo "FAIL 1: wrong error"; exit 1; }
echo "ok  concurrent reservations of one loan: second waits for the lock and is refused"

# 2. A reservation and a cash repayment of the same loan at the same time -> the repayment is refused.
session "select staff.save_payroll_employee('$PB', '$EMP', '{}', '$(line "$L2")'); select pg_sleep(3);" > /tmp/cc_a2.log 2>&1 &
A=$!
sleep 1
if session "select staff.record_debt_entry('loan', '$L2', 'cash_repayment', 1000, 'คืนเงินสดพร้อมกัน');" > /tmp/cc_b2.log 2>&1; then
  echo "FAIL 2: repayment accepted while the same balance was being reserved"; exit 1
fi
wait $A || { cat /tmp/cc_a2.log; echo "FAIL 2: reservation failed"; exit 1; }
grep -q 'ยอดที่จองหัก' /tmp/cc_b2.log || { cat /tmp/cc_b2.log; echo "FAIL 2: wrong error"; exit 1; }
echo "ok  concurrent reservation + cash repayment: repayment waits and is refused"

# 3. Balance never negative after all of the above.
[ "$(P -c "select count(*) from staff.loan_status where contract_no like '%-$RUN' and balance < 0")" = 0 ] || { echo "FAIL 3"; exit 1; }
echo "ALL PAYROLL CONCURRENCY CHECKS PASSED"
