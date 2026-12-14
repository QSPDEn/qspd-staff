#!/usr/bin/env bash
# Concurrency checks for clock-in paths (run on a throw-away database only, never on production).
# Session A records a clock and holds its transaction open; session B records for the SAME employee meanwhile.
# With the per-employee lock B waits for A, then sees A's row and is refused as a duplicate.
# Usage: DB_URL=postgresql://... bash face_kiosk_concurrency_test.sh
set -euo pipefail
DB_URL=${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}
P() { psql "$DB_URL" ${PSQL_ARGS:-} -v ON_ERROR_STOP=1 -qAt "$@"; }
RUN=kc$(date +%s%N | tail -c 7)
uuid() { cat /proc/sys/kernel/random/uuid; }
KIOSK=$(uuid); EMPU=$(uuid); HR1=$(uuid); HR2=$(uuid)

# Committed setup (unique names). Matches, photos and an enrolment are inserted directly: this file tests
# locking, not recognition (see app/tests/integration/face-kiosk.test.ts for that).
P <<SQL
insert into auth.users (id) values ('$KIOSK'), ('$EMPU'), ('$HR1'), ('$HR2');
insert into staff.employees (employee_code, full_name, role, user_id) values
  ('E$RUN', 'Emp $RUN', 'employee', '$EMPU'), ('F$RUN', 'Fallback $RUN', 'employee', null), ('H1$RUN', 'HR1 $RUN', 'hr', '$HR1'), ('H2$RUN', 'HR2 $RUN', 'hr', '$HR2');
insert into staff.work_sites (name, latitude, longitude, radius_m) values ('Site $RUN', 13.7563, 100.5018, 150);
insert into staff.kiosk_devices (name, user_id, site_id, supervisor_id)
  select 'K $RUN', '$KIOSK', s.id, e.id from staff.work_sites s, staff.employees e
  where s.name = 'Site $RUN' and e.employee_code = 'H1$RUN';
update staff.face_settings set enabled = true;
insert into staff.face_operators (employee_id, can_enroll, can_review)
  select id, true, true from staff.employees where employee_code = 'H1$RUN';
insert into staff.face_consents (employee_id, notice_version, method)
  select id, 'v-test', 'paper_signed' from staff.employees where employee_code = 'E$RUN';
insert into staff.face_enrollments (employee_id, consent_id, status, model_id, sample_count)
  select e.id, c.id, 'active', 'human-3.3.6-faceres', 0 from staff.employees e
  join staff.face_consents c on c.employee_id = e.id where e.employee_code = 'E$RUN';
SQL
EMP=$(P -c "select id from staff.employees where employee_code = 'E$RUN'")
KID=$(P -c "select id from staff.kiosk_devices where name = 'K $RUN'")
ENR=$(P -c "select id from staff.face_enrollments where employee_id = '$EMP'")
match() {  # a fresh matched attempt for the employee, bound to its enrolment and consent
  P -c "insert into staff.kiosk_match_attempts (kiosk_id, kind, result, employee_id, enrollment_id, consent_id,
          best_score, model_id, expires_at)
        select '$KID', '$1', 'matched', '$EMP', en.id, en.consent_id, 0.9, 'human-3.3.6-faceres', now() + interval '5 minutes'
        from staff.face_enrollments en where en.id = '$ENR' returning id" | head -1
}
photo() {  # an uploaded photo owned by $1 (auth uid)
  local name="$1/2026-12-14/$RUN-$(uuid).jpg"
  P -c "insert into storage.objects (bucket_id, name, owner_id) values ('staff-selfies', '$name', '$1')" >/dev/null
  echo "$name"
}
as() {  # $1 = auth uid, $2 = SQL; one transaction
  P <<SQL
select set_config('request.jwt.claim.sub', '$1', false) \g /dev/null
set role authenticated;
begin;
$2
commit;
SQL
}
kclock() { echo "select (staff.kiosk_clock('$1', '$2', '$(uuid)', 13.7563, 100.5018, 10, '$(photo "$KIOSK")')).status;"; }
accepted() { P -c "select count(*) from staff.attendance_logs where employee_id = '$EMP' and kind = '$1' and status = 'accepted'"; }

# 1. Two kiosk matches of the same person confirmed at the same moment -> one accepted, one duplicate.
M1=$(match in); M2=$(match in)
as "$KIOSK" "$(kclock "$M1" in) select pg_sleep(3);" > /tmp/kc_a1.log 2>&1 &
A=$!; sleep 1
as "$KIOSK" "$(kclock "$M2" in)" > /tmp/kc_b1.log 2>&1 || { cat /tmp/kc_b1.log; echo "FAIL 1: second call errored"; exit 1; }
wait $A || { cat /tmp/kc_a1.log; echo "FAIL 1: first call failed"; exit 1; }
[ "$(accepted in)" = 1 ] || { echo "FAIL 1: $(accepted in) accepted clock-ins (expected 1)"; exit 1; }
grep -q rejected /tmp/kc_b1.log || { cat /tmp/kc_b1.log; echo "FAIL 1: second not rejected"; exit 1; }
echo "ok  two kiosk confirmations at once: one accepted, the other waits and is a duplicate"

# 2. Kiosk clock-out and the employee's own phone clock-out at the same moment -> one accepted.
M3=$(match out)
as "$KIOSK" "$(kclock "$M3" out) select pg_sleep(3);" > /tmp/kc_a2.log 2>&1 &
A=$!; sleep 1
as "$EMPU" "select (staff.clock_in_out('out', 13.7563, 100.5018, 10, '$(photo "$EMPU")')).status;" > /tmp/kc_b2.log 2>&1 \
  || { cat /tmp/kc_b2.log; echo "FAIL 2: phone call errored"; exit 1; }
wait $A || { cat /tmp/kc_a2.log; echo "FAIL 2: kiosk call failed"; exit 1; }
[ "$(accepted out)" = 1 ] || { echo "FAIL 2: $(accepted out) accepted clock-outs (expected 1)"; exit 1; }
echo "ok  kiosk + existing phone clock-in at once: one accepted, the other is a duplicate"

# 3. Two fallback requests of the same person approved at the same moment by two HR users -> one accepted.
# (another employee, so the kiosk clock-in from check 1 does not interfere)
R1=$(uuid); R2=$(uuid)
for R in $R1 $R2; do
  as "$KIOSK" "select staff.kiosk_manual_request('in', 'F$RUN', '$R', 13.7563, 100.5018, 10, '$(photo "$KIOSK")');" >/dev/null
done
Q1=$(P -c "select id from staff.kiosk_manual_requests where request_id = '$R1'")
Q2=$(P -c "select id from staff.kiosk_manual_requests where request_id = '$R2'")
as "$HR1" "select staff.kiosk_manual_decide('$Q1', true, 'seen in person'); select pg_sleep(3);" > /tmp/kc_a3.log 2>&1 &
A=$!; sleep 1
as "$HR2" "select staff.kiosk_manual_decide('$Q2', true, 'seen in person');" > /tmp/kc_b3.log 2>&1 || { cat /tmp/kc_b3.log; echo "FAIL 3: errored"; exit 1; }
wait $A || { cat /tmp/kc_a3.log; echo "FAIL 3: first approval failed"; exit 1; }
N3=$(P -c "select count(*) from staff.attendance_logs a join staff.employees e on e.id = a.employee_id where e.employee_code = 'F$RUN' and a.status = 'accepted'")
[ "$N3" = 1 ] || { echo "FAIL 3: $N3 accepted rows from two approvals (expected 1)"; exit 1; }
echo "ok  two fallback approvals at once: one accepted, the other recorded as a duplicate"

# 4. Scan matched -> face revoked in another session while the kiosk waits -> confirmation is refused.
M4=$(match out)
as "$HR1" "select staff.face_revoke('$EMP', 'consent withdrawn (test)', true); select pg_sleep(3);" > /tmp/kc_a4.log 2>&1 &
A=$!; sleep 1
if as "$KIOSK" "$(kclock "$M4" out)" > /tmp/kc_b4.log 2>&1; then
  cat /tmp/kc_b4.log; echo "FAIL 4: clock accepted after the face was revoked"; exit 1
fi
wait $A || { cat /tmp/kc_a4.log; echo "FAIL 4: revoke failed"; exit 1; }
grep -q 'revoked' /tmp/kc_b4.log || { cat /tmp/kc_b4.log; echo "FAIL 4: wrong error"; exit 1; }
echo "ok  revoke during a pending confirmation: the kiosk waits and is refused"
# 5. Scan matched -> the EMPLOYEE withdraws their own consent in another session while the kiosk waits -> refused.
P <<SQL
insert into staff.face_consents (employee_id, notice_version, method)
  select id, 'v-test', 'paper_signed' from staff.employees where employee_code = 'E$RUN';
insert into staff.face_enrollments (employee_id, consent_id, status, model_id, sample_count)
  select e.id, c.id, 'active', 'human-3.3.6-faceres', 0 from staff.employees e
  join staff.face_consents c on c.employee_id = e.id and c.withdrawn_at is null where e.employee_code = 'E$RUN';
SQL
ENR=$(P -c "select id from staff.face_enrollments where employee_id = '$EMP' and status = 'active'")
M5=$(match out)
as "$EMPU" "select staff.face_withdraw_my_consent('test'); select pg_sleep(3);" > /tmp/kc_a5.log 2>&1 &
A=$!; sleep 1
if as "$KIOSK" "$(kclock "$M5" out)" > /tmp/kc_b5.log 2>&1; then
  cat /tmp/kc_b5.log; echo "FAIL 5: clock accepted after the employee withdrew consent"; exit 1
fi
wait $A || { cat /tmp/kc_a5.log; echo "FAIL 5: withdrawal failed"; exit 1; }
grep -Eq 'revoked|match expired' /tmp/kc_b5.log || { cat /tmp/kc_b5.log; echo "FAIL 5: wrong error"; exit 1; }
echo "ok  employee withdraws consent during a pending confirmation: the kiosk waits and is refused"

# 6. HR approves a fallback request while the employee is being set inactive in another session -> refused.
R3=$(uuid)
as "$KIOSK" "select staff.kiosk_manual_request('out', 'F$RUN', '$R3', 13.7563, 100.5018, 10, '$(photo "$KIOSK")');" >/dev/null
Q3=$(P -c "select id from staff.kiosk_manual_requests where request_id = '$R3'")
P -c "begin; update staff.employees set active = false where employee_code = 'F$RUN'; select pg_sleep(3); commit;" > /tmp/kc_a6.log 2>&1 &
A=$!; sleep 1
as "$HR2" "select status, check_failed from staff.kiosk_manual_decide('$Q3', true, 'seen in person');" > /tmp/kc_b6.log 2>&1 \
  || { cat /tmp/kc_b6.log; echo "FAIL 6: errored"; exit 1; }
wait $A
grep -q 'rejected|employee_inactive' /tmp/kc_b6.log || { cat /tmp/kc_b6.log; echo "FAIL 6: approval not refused"; exit 1; }
echo "ok  approval while the employee is deactivated: waits, then refused as employee_inactive"
echo "ALL FACE KIOSK CONCURRENCY CHECKS PASSED"
