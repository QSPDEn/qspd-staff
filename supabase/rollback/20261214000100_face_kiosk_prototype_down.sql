-- Rolls back 20261214000100_face_kiosk_prototype.sql. Run by hand, only after a decision to remove the prototype.
-- Quick switch-off WITHOUT removing anything:  update staff.face_settings set enabled = false;
--
-- What this keeps: every attendance row (including rows made by the kiosk; their extra columns are dropped,
-- the clock time, employee, status and photo path stay). What it deletes for good: face templates, enrolments,
-- consents, kiosk devices, match attempts, fallback requests, purge run log and the face audit trail. Export them first if needed.
-- The template encryption key in Vault is removed last.
-- Kept on purpose: staff.lock_employee_clock() and the per-employee lock inside staff.clock_in_out(). They close a
-- race in the phone clock-in too (two requests at the same moment could both pass the 2-minute duplicate check)
-- and change nothing else. To also remove them, re-create clock_in_out from 20261210000200 first, then drop the helper.
begin;

drop policy if exists qspd_staff_kiosk_photo_insert on storage.objects;
select cron.unschedule(jobid) from cron.job where jobname = 'qspd-staff-purge-face-data';

-- Restore the phase-1 photo visibility rule.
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
  if v_owner = auth.uid() then
    return staff.current_employee_id() is not null;
  end if;
  select id into v_emp from staff.employees where user_id = v_owner;
  return v_emp is not null and staff.can_view_employee(v_emp);
end
$$;

alter table staff.attendance_logs disable trigger only_void;
alter table staff.attendance_logs
  drop constraint if exists attendance_kiosk_fields,
  drop column if exists verify_method, drop column if exists kiosk_id, drop column if exists kiosk_request_id,
  drop column if exists match_attempt_id, drop column if exists manual_request_id, drop column if exists face_model,
  drop column if exists face_score, drop column if exists face_margin, drop column if exists liveness,
  drop column if exists approved_by;
alter table staff.attendance_logs enable trigger only_void;

drop trigger if exists guard_kiosk_link on staff.employees;

drop function if exists staff.kiosk_manual_decide(uuid, boolean, text);
drop function if exists staff.kiosk_manual_request(staff.clock_kind, text, uuid, double precision, double precision, double precision, text, uuid);
drop function if exists staff.kiosk_clock(uuid, staff.clock_kind, uuid, double precision, double precision, double precision, text, timestamptz, text);
drop function if exists staff.kiosk_location_issue(uuid, double precision, double precision, double precision);
drop function if exists staff.kiosk_check_photo(text);
drop function if exists staff.kiosk_cancel_match(uuid, text);
drop function if exists staff.kiosk_identify(staff.clock_kind, text, integer, jsonb, jsonb, jsonb);
drop function if exists staff.kiosk_require();
drop function if exists staff.kiosk_whoami();
drop function if exists staff.face_enrollment_overview();
drop function if exists staff.face_revoke(uuid, text, boolean);
drop function if exists staff.face_review_enrollment(uuid, boolean, text);
drop function if exists staff.face_enroll(uuid, text, jsonb);
drop function if exists staff.face_record_consent(uuid, text, text, text);
drop function if exists staff.face_set_operator(uuid, boolean, boolean);
drop function if exists staff.kiosk_revoke(uuid, text);
drop function if exists staff.kiosk_register(text, text, uuid, uuid);
drop function if exists staff.kiosk_set_supervisor(uuid, uuid, text);
drop function if exists staff.face_my_status();
drop function if exists staff.face_withdraw_my_consent(text);
drop function if exists staff.face_purge_expired();
drop function if exists staff.face_delete_templates(uuid);
drop function if exists staff.face_scores(real[], uuid);
drop function if exists staff.face_decrypt(bytea);
drop function if exists staff.face_encrypt(real[]);
drop function if exists staff.face_dot(real[], real[]);
drop function if exists staff.face_vec(jsonb);
drop function if exists staff.face_unit_vector(jsonb, integer);
drop function if exists staff.face_key();

-- Tables protected by no-delete triggers are dropped whole (drop does not fire row triggers).
drop table if exists staff.face_purge_runs;
drop table if exists staff.kiosk_manual_requests;
drop table if exists staff.kiosk_match_attempts;
drop table if exists staff.face_audit;
drop table if exists staff.face_templates;
drop table if exists staff.face_enrollments;
drop type if exists staff.face_enrollment_status;
drop table if exists staff.face_consents;
drop table if exists staff.kiosk_devices;
drop function if exists staff.guard_kiosk_employee_link();
drop function if exists staff.current_kiosk_id();
drop function if exists staff.face_log(text, uuid, uuid, jsonb);
drop table if exists staff.face_operators;
drop function if exists staff.face_can(text);
drop table if exists staff.face_settings;

delete from vault.secrets where name = 'qspd_face_template_key';

commit;
