-- QSPD Staff, phase 4: payroll worksheet for GENERAL staff (enter/pull data, calculate, review, close,
-- slips, confirm payment), registers (loans, advances, water/snacks), tiered diligence bonus (เบี้ยขยัน),
-- legacy imports and opening balances.
--
-- Rules this file enforces (user, 12 Dec 2026):
--   * A formula is used for real money only when staff.formula_rules.status = 'enabled'. Everything else is
--     entered by hand as a verified amount ("รอตรวจเงื่อนไข"). Seeds enable ONLY what the user confirmed.
--   * Security guards (pay_group 'security_guard'): manual verified amounts only, never a calculated line,
--     never the diligence bonus until confirmed. Slip note "รอตรวจสูตรเฉพาะ รปภ.".
--   * Work period, pay date and SSO month are stored separately; the SSO month is chosen and confirmed per
--     period (no automatic rule until the accountant confirms the proposal in docs/payroll-worksheet-th.md).
--   * Debts (loans, advances, water/snacks) are cut only when a payment is confirmed. Cancelling a payment
--     adds reversal entries; nothing is deleted. Satang are never dropped: paid vs due differences are kept.
--   * Legacy payroll history is stored as approved, never recalculated, never paid or deducted again.
--   * Closing a period writes the existing slip DRAFTS through staff.import_payslips (PR #6), so the
--     draft/published split, PDF versioning and Payroll-only permissions stay exactly as they are.
-- Nothing outside schema "staff" is created or changed.

-- ---------------------------------------------------------------------------
-- 0. Work schedule settings (general staff)
-- ---------------------------------------------------------------------------
alter table staff.settings
  add column work_end_time        time(0) not null default '17:30:00',
  add column break_start_time     time(0) not null default '12:00:00',
  add column break_end_time       time(0) not null default '13:00:00',
  add column normal_hours_per_day numeric(4, 2) not null default 8 check (normal_hours_per_day > 0 and normal_hours_per_day <= 12),
  add column weekly_rest_dow      smallint not null default 0 check (weekly_rest_dow between 0 and 6),  -- 0 = Sunday
  add check (break_end_time > break_start_time);   -- no start<end check: tests and future shifts may cross midnight
grant update (work_end_time, break_start_time, break_end_time, normal_hours_per_day, weekly_rest_dow)
  on staff.settings to authenticated;  -- settings_update policy keeps this admin-only

-- ---------------------------------------------------------------------------
-- 1. Formula register (codes match the review document "ทะเบียนสูตรเงินเดือน")
-- ---------------------------------------------------------------------------
create table staff.formula_rules (
  code          text primary key check (code ~ '^[A-Z][A-Z0-9_]{0,19}$'),
  id            uuid not null unique default gen_random_uuid(),
  title         text not null,
  status        text not null check (status in ('enabled', 'needs_confirmation', 'pending')),
  legal_source  text,
  effective_from date,
  note          text,
  enabled_note  text,               -- who confirmed and on what basis
  enabled_at    timestamptz,
  enabled_by    uuid references staff.employees (id),
  updated_at    timestamptz not null default now(),
  check ((status = 'enabled') = (enabled_at is not null)),
  check (status <> 'enabled' or length(trim(coalesce(enabled_note, ''))) >= 5)
);

insert into staff.formula_rules (code, title, status, legal_source, note, enabled_note, enabled_at) values
 ('W1', 'รายเดือน: เงินเดือน ÷ 2 ต่องวด', 'enabled', 'ข้อตกลงบริษัท · พ.ร.บ.คุ้มครองแรงงาน ม.70',
  'ทำงานครบงวด ไม่มีลาไม่รับค่าจ้าง ไม่เข้า/ออกกลางงวด', 'ผู้ใช้ยืนยัน 10 ธ.ค. 2569', now()),
 ('W2', 'รายเดือน ลาไม่รับค่าจ้าง: เงินเดือน ÷ 2 − (เงินเดือน ÷ 30 ÷ 8 × ชม.ลาไม่รับค่าจ้างที่อนุมัติ/ตรวจแล้ว)', 'needs_confirmation',
  'นโยบายบริษัท (ผู้ใช้ยืนยัน 12 ธ.ค. 2569) · ต้องตรวจ พ.ร.บ.คุ้มครองแรงงาน (ม.68 ค่าจ้างต่อวัน/ชม., ม.70, ม.76) และสิทธิเดิมก่อนเปิดเงินจริง',
  'เฉพาะรายเดือนที่มีสิทธิเงินเดือนเต็มงวด · ลาเป็นชั่วโมงจริง (เช้า 3.5 ชม. บ่าย 4.5 ชม.) · ไม่ใช้กับลาทั้งเดือน เข้าใหม่ ลาออก เปลี่ยนเงินเดือนกลางงวด (W4) · เปิดได้เมื่อกำหนดวันเริ่มใช้', null, null),
 ('W4', 'รายเดือน: เข้าใหม่/ลาออก/ลาไม่รับค่าจ้างทั้งเดือน/เปลี่ยนเงินเดือนกลางงวด', 'pending', 'ต้องแยกวิธีและส่งตัวอย่างให้ผู้ใช้ตรวจ',
  'กรอกยอดปรับที่ตรวจแล้วเอง', null, null),
 ('W3', 'รายวัน: อัตรา × (วันทำงาน + วันหยุด/วันลาที่มีสิทธิได้ค่าจ้าง)', 'needs_confirmation',
  'พ.ร.บ.คุ้มครองแรงงาน ม.56, 57, 59, 62', 'HR กรอกจำนวนวันหยุด/วันลาที่ได้ค่าจ้างเอง', null, null),
 ('R_DAY', 'เบี้ยเลี้ยง: อัตรารายคน × วันมาทำงาน', 'enabled', 'ข้อตกลงบริษัท',
  'จ่ายเฉพาะวันมาทำงาน', 'ผู้ใช้ยืนยัน 12 ธ.ค. 2569', now()),
 ('S_DAY', 'ค่าทักษะ/ค่าฝีมือ: อัตรารายคน × วันมาทำงาน', 'enabled', 'ข้อตกลงบริษัท',
  'จ่ายเฉพาะวันมาทำงาน', 'ผู้ใช้ยืนยัน 12 ธ.ค. 2569', now()),
 ('T_U_V', 'ค่าสกปรก / ค่าตำแหน่ง / ค่าเซฟตี้', 'pending', null, 'รอตรวจเงื่อนไข แยกรายบุคคล', null, null),
 ('H1', 'อัตราต่อชั่วโมง รายเดือน = ค่าจ้างที่เข้าฐาน ÷ 30 ÷ ชม.ปกติ', 'needs_confirmation', 'ม.68', null, null, null),
 ('H2', 'อัตราต่อชั่วโมง รายวัน = ค่าจ้างที่เข้าฐาน ÷ ชม.ปกติ', 'needs_confirmation', 'ม.68', null, null, null),
 ('O1', 'OT วันทำงาน ≥ 1.5 เท่า', 'needs_confirmation', 'ม.61', 'คงอัตราเดิมถ้าสูงกว่า', null, null),
 ('D1', 'ทำงานวันหยุด ผู้มีสิทธิค่าจ้างวันหยุด ≥ 1 เท่า', 'needs_confirmation', 'ม.62(1)', null, null, null),
 ('D2', 'ทำงานวันหยุด ผู้ไม่มีสิทธิค่าจ้างวันหยุด ≥ 2 เท่า', 'needs_confirmation', 'ม.62(2)', null, null, null),
 ('O2', 'OT วันหยุด ≥ 3 เท่า (คูณครั้งเดียว)', 'needs_confirmation', 'ม.63', null, null, null),
 ('S1', 'ประกันสังคม: ฐานรวมเดือน จำกัด 1,650–17,500 × 5% ปัดตาม ม.46', 'needs_confirmation',
  'พ.ร.บ.ประกันสังคม ม.46, 47 · กฎกระทรวงค่าจ้างขั้นต่ำ/ขั้นสูง ม.33 พ.ศ. 2568 (1 ม.ค. 2569)', null, null, null),
 ('S2', 'ประกันสังคมงวดนี้ = ยอดเดือน − ที่หักแล้วในเดือนเดียวกัน', 'needs_confirmation', 'ม.47', null, null, null),
 ('T1', 'ภาษีหัก ณ ที่จ่ายเงินเดือน ม.50(1)', 'pending', 'ประมวลรัษฎากร ม.50(1)', 'กรอกยอดที่บัญชีตรวจ', null, null),
 ('F1', 'กองทุนสงเคราะห์ลูกจ้าง: เงินสะสมลูกจ้าง', 'pending', 'พ.ร.บ.คุ้มครองแรงงาน ม.126–138 · พ.ร.ฎ. 2569 (เริ่ม 1 ม.ค. 2570)',
  'ยังไม่ได้เห็นอัตราจากตัวบท', null, null),
 ('F2', 'กองทุนสงเคราะห์ลูกจ้าง: เงินสมทบนายจ้าง (ไม่หักจากสุทธิ)', 'pending', 'เหมือน F1', null, null, null),
 ('DILIGENCE', 'เบี้ยขยันขั้นบันได 500 / 750 / 1,000', 'enabled', 'ข้อตกลงบริษัท',
  'รอบประเมิน = 2 งวด จ่ายครั้งเดียวในงวดจ่ายวันที่ 1', 'ผู้ใช้ยืนยันกติกา 12 ธ.ค. 2569', now());

create trigger touch before update on staff.formula_rules for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.formula_rules for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.formula_rules for each row execute function staff.block_change();

-- Admin only: enabling a formula for real money needs a note of who confirmed it.
create function staff.set_formula_status(p_code text, p_status text, p_note text, p_effective_from date default null)
returns staff.formula_rules
language plpgsql security definer set search_path = '' as $$
declare v staff.formula_rules;
begin
  if staff.my_role() is distinct from 'admin' then
    raise exception 'only an admin may change formula status' using errcode = '42501';
  end if;
  if p_status = 'enabled' and length(trim(coalesce(p_note, ''))) < 5 then
    raise exception 'ต้องระบุผู้ยืนยันและแหล่งอ้างอิงก่อนเปิดใช้สูตร' using errcode = '22023';
  end if;
  if p_status = 'enabled' and p_code = 'W2'
     and coalesce(p_effective_from, (select effective_from from staff.formula_rules where code = 'W2')) is null then
    raise exception 'นโยบายลาไม่รับค่าจ้าง (W2) ต้องกำหนดวันเริ่มใช้ก่อนเปิด' using errcode = '22023';
  end if;
  update staff.formula_rules set status = p_status,
    effective_from = coalesce(p_effective_from, effective_from),
    enabled_note = case when p_status = 'enabled' then trim(p_note) else enabled_note end,
    enabled_at = case when p_status = 'enabled' then now() else null end,
    enabled_by = case when p_status = 'enabled' then staff.current_employee_id() else null end,
    note = case when p_status <> 'enabled' and p_note is not null then trim(p_note) else note end
  where code = p_code returning * into v;
  if not found then raise exception 'unknown formula %', p_code; end if;
  return v;
end
$$;

create function staff.formula_enabled(p_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select status = 'enabled' from staff.formula_rules where code = p_code), false)
$$;

-- ---------------------------------------------------------------------------
-- 2. Pay items with four SEPARATE base flags (never inferred from "paid per day worked")
-- ---------------------------------------------------------------------------
create table staff.pay_items (
  code          text primary key check (code ~ '^[A-Z][A-Z0-9_]{0,29}$'),
  id            uuid not null unique default gen_random_uuid(),
  name          text not null,
  kind          text not null check (kind in ('income', 'deduction', 'employer')),
  slip_field    text not null check (slip_field in ('base_pay', 'ot_pay', 'allowance', 'skill_pay', 'extra_pay',
                  'social_security', 'tax', 'loan', 'other_deduction', 'none')),
  formula_code  text references staff.formula_rules (code),
  register_kind text check (register_kind in ('loan', 'advance', 'snack', 'diligence')),
  in_ot_base    text not null default 'pending' check (in_ot_base in ('yes', 'no', 'pending')),
  in_sso_base   text not null default 'pending' check (in_sso_base in ('yes', 'no', 'pending')),
  taxable       text not null default 'pending' check (taxable in ('yes', 'no', 'pending')),
  in_fund_base  text not null default 'pending' check (in_fund_base in ('yes', 'no', 'pending')),
  condition_note text,
  active        boolean not null default true,
  sort          integer not null default 100,
  updated_at    timestamptz not null default now(),
  check ((kind = 'employer') = (slip_field = 'none')),
  check (kind = 'income' or slip_field not in ('base_pay', 'ot_pay', 'allowance', 'skill_pay', 'extra_pay')),
  check (kind <> 'income' or slip_field in ('base_pay', 'ot_pay', 'allowance', 'skill_pay', 'extra_pay'))
);
insert into staff.pay_items (code, name, kind, slip_field, formula_code, register_kind,
  in_ot_base, in_sso_base, taxable, in_fund_base, condition_note, sort) values
 ('WAGE_MONTHLY', 'เงินเดือน', 'income', 'base_pay', 'W1', null, 'yes', 'yes', 'yes', 'yes', 'ชีตฐานเงินเดือน คอลัมน์ P', 10),
 ('WAGE_DAILY', 'ค่าแรงรายวัน', 'income', 'base_pay', 'W3', null, 'yes', 'yes', 'yes', 'yes', 'คอลัมน์ Q', 11),
 ('WAGE_ADJUST', 'ปรับค่าจ้าง (เข้า/ออกกลางงวด, เปลี่ยนเงินเดือน)', 'income', 'base_pay', 'W4', null, 'yes', 'yes', 'yes', 'pending', 'กรอกยอดที่ตรวจแล้ว (ใส่ติดลบไม่ได้ ใช้รายการหักแทน)', 12),
 ('OT_WORKDAY', 'OT วันทำงาน', 'income', 'ot_pay', 'O1', null, 'no', 'no', 'yes', 'pending', 'ฐานกองทุน: รอบัญชียืนยัน', 20),
 ('HOLIDAY_WORK', 'ค่าทำงานในวันหยุด', 'income', 'ot_pay', 'D1', null, 'no', 'pending', 'yes', 'pending', 'D1 หรือ D2 ตามสิทธิค่าจ้างวันหยุด', 21),
 ('HOLIDAY_OT', 'OT วันหยุด', 'income', 'ot_pay', 'O2', null, 'no', 'no', 'yes', 'pending', 'ฐานกองทุน: รอบัญชียืนยัน', 22),
 ('ALLOWANCE', 'เบี้ยเลี้ยง', 'income', 'allowance', 'R_DAY', null, 'pending', 'yes', 'yes', 'yes', 'คอลัมน์ R จ่ายเฉพาะวันมาทำงาน', 30),
 ('SKILL', 'ค่าทักษะ/ค่าฝีมือ', 'income', 'skill_pay', 'S_DAY', null, 'pending', 'yes', 'yes', 'yes', 'คอลัมน์ S จ่ายเฉพาะวันมาทำงาน', 31),
 ('DIRTY', 'ค่าสกปรก', 'income', 'extra_pay', 'T_U_V', null, 'pending', 'pending', 'yes', 'pending', 'คอลัมน์ T รอตรวจเงื่อนไข', 32),
 ('POSITION', 'ค่าตำแหน่ง', 'income', 'extra_pay', 'T_U_V', null, 'pending', 'pending', 'yes', 'pending', 'คอลัมน์ U รอตรวจเงื่อนไข', 33),
 ('SAFETY', 'ค่าเซฟตี้', 'income', 'extra_pay', 'T_U_V', null, 'pending', 'pending', 'yes', 'pending', 'คอลัมน์ V รอตรวจเงื่อนไข', 34),
 ('DILIGENCE', 'เบี้ยขยัน', 'income', 'extra_pay', 'DILIGENCE', 'diligence', 'pending', 'pending', 'yes', 'pending', 'ฐาน OT/ปกส./กองทุน รอตรวจเงื่อนไข', 35),
 ('GUARD_PAY', 'ค่าจ้าง รปภ. (ยอดที่ตรวจแล้ว)', 'income', 'base_pay', null, null, 'no', 'pending', 'yes', 'pending', 'รอตรวจสูตรเฉพาะ รปภ.', 40),
 ('GUARD_OT', 'OT รปภ. (ยอดที่ตรวจแล้ว)', 'income', 'ot_pay', null, null, 'no', 'no', 'yes', 'no', 'รอตรวจสูตรเฉพาะ รปภ.', 41),
 ('CONTRACT', 'ยอดเหมา', 'income', 'base_pay', null, null, 'no', 'no', 'yes', 'no', 'ตามใบงาน', 45),
 ('PHONE', 'ค่าโทรศัพท์', 'income', 'extra_pay', null, null, 'pending', 'pending', 'yes', 'pending', 'ฐาน ปกส./กองทุน รอตรวจเงื่อนไข', 36),
 ('OTHER_INCOME', 'รายได้อื่น', 'income', 'extra_pay', null, null, 'pending', 'pending', 'yes', 'pending', 'ต้องระบุเหตุผล', 49),
 ('SSO', 'ประกันสังคม', 'deduction', 'social_security', 'S2', null, 'no', 'no', 'no', 'no', null, 60),
 ('TAX', 'ภาษีหัก ณ ที่จ่าย', 'deduction', 'tax', 'T1', null, 'no', 'no', 'no', 'no', 'กรอกยอดที่บัญชีตรวจ', 61),
 ('FUND_EMPLOYEE', 'กองทุนสงเคราะห์ลูกจ้าง (เงินสะสม)', 'deduction', 'other_deduction', 'F1', null, 'no', 'no', 'no', 'no', 'ปิดจนกว่าบัญชียืนยัน', 62),
 ('LOAN', 'ผ่อนเงินกู้', 'deduction', 'loan', null, 'loan', 'no', 'no', 'no', 'no', 'ตัดหนี้เมื่อยืนยันจ่าย', 70),
 ('ADVANCE', 'เงินเบิก', 'deduction', 'other_deduction', null, 'advance', 'no', 'no', 'no', 'no', 'ตัดหนี้เมื่อยืนยันจ่าย', 71),
 ('SNACK', 'ค่าน้ำ/ขนม', 'deduction', 'other_deduction', null, 'snack', 'no', 'no', 'no', 'no', 'ตัดหนี้เมื่อยืนยันจ่าย', 72),
 ('OTHER_DEDUCTION', 'รายการหักอื่น', 'deduction', 'other_deduction', null, null, 'no', 'no', 'no', 'no', 'ต้องระบุเหตุผล', 79),
 ('FUND_EMPLOYER', 'กองทุนสงเคราะห์ลูกจ้าง (เงินสมทบนายจ้าง)', 'employer', 'none', 'F2', null, 'no', 'no', 'no', 'no', 'ค่าใช้จ่ายบริษัท ไม่หักจากสุทธิ', 90);

create trigger touch before update on staff.pay_items for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.pay_items for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.pay_items for each row execute function staff.block_change();

-- ---------------------------------------------------------------------------
-- 3. Per-person payroll profile and rates (sheet ฐานเงินเดือน, year columns P–W)
-- ---------------------------------------------------------------------------
create table staff.payroll_profiles (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null unique references staff.employees (id),
  pay_group       text not null default 'general'
                  check (pay_group in ('general', 'security_guard', 'contractor', 'intern', 'other')),
  pay_basis       text not null default 'manual' check (pay_basis in ('monthly', 'daily', 'manual')),
  rest_weekdays   smallint[],     -- null = settings.weekly_rest_dow; per-person exception otherwise
  holiday_pay_entitled boolean,   -- entitled to pay on WEEKLY rest days (D1 vs D2); null = not confirmed
  sso_mode        text not null default 'unconfirmed' check (sso_mode in ('deduct', 'none', 'unconfirmed')),
  tax_mode        text not null default 'unconfirmed' check (tax_mode in ('manual', 'none', 'unconfirmed')),
  fund_mode       text not null default 'unconfirmed' check (fund_mode in ('member', 'not_member', 'unconfirmed')),
  diligence_mode  text not null default 'unconfirmed' check (diligence_mode in ('eligible', 'not_eligible', 'unconfirmed')),
  payment_method  text check (payment_method in ('transfer', 'cash')),
  confirmed_note  text,           -- e.g. "บัญชียืนยัน 2 ธ.ค. 2569"
  updated_at      timestamptz not null default now(),
  updated_by      uuid references staff.employees (id) default staff.current_employee_id(),
  -- Guards: no general formulas, no automatic diligence bonus.
  check (pay_group <> 'security_guard' or (pay_basis = 'manual' and diligence_mode <> 'eligible')),
  check (rest_weekdays is null or rest_weekdays <@ array[0,1,2,3,4,5,6]::smallint[])
);
create trigger touch before update on staff.payroll_profiles for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.payroll_profiles for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.payroll_profiles for each row execute function staff.block_change();

create table staff.pay_rates (
  id                uuid primary key default gen_random_uuid(),
  employee_id       uuid not null references staff.employees (id),
  effective_from    date not null,
  monthly_salary    numeric(12, 2) check (monthly_salary >= 0),   -- P
  daily_wage        numeric(12, 2) check (daily_wage >= 0),       -- Q
  allowance_per_day numeric(12, 2) check (allowance_per_day >= 0),-- R
  skill_per_day     numeric(12, 2) check (skill_per_day >= 0),    -- S
  dirty_amount      numeric(12, 2) check (dirty_amount >= 0),     -- T
  position_amount   numeric(12, 2) check (position_amount >= 0),  -- U
  safety_amount     numeric(12, 2) check (safety_amount >= 0),    -- V
  extras_total_w    numeric(12, 2) check (extras_total_w >= 0),   -- W, check only (never paid)
  tuv_basis         text not null default 'unconfirmed'
                    check (tuv_basis in ('unconfirmed', 'per_day', 'per_period', 'per_month')),
  source            text,           -- e.g. "ฐานเงินเดือน 2569 แถว 12" or a cell comment
  created_by        uuid references staff.employees (id) default staff.current_employee_id(),
  created_at        timestamptz not null default now(),
  unique (employee_id, effective_from),
  check (extras_total_w is null or extras_total_w = coalesce(allowance_per_day, 0) + coalesce(skill_per_day, 0)
         + coalesce(dirty_amount, 0) + coalesce(position_amount, 0) + coalesce(safety_amount, 0))
);
create trigger audit after insert or update or delete on staff.pay_rates for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.pay_rates for each row execute function staff.block_change();

-- ---------------------------------------------------------------------------
-- 4. Statutory tables (effective-dated, with sources)
-- ---------------------------------------------------------------------------
create table staff.sso_rules (
  id             uuid primary key default gen_random_uuid(),
  effective_from date not null unique,
  effective_to   date,
  min_base       numeric(12, 2) not null,
  max_base       numeric(12, 2) not null,
  employee_rate  numeric(6, 4) not null check (employee_rate >= 0 and employee_rate < 0.2),
  rounding       text not null default 'baht_half_up_s46',  -- s.46: >= 50 satang -> 1 baht, else dropped
  source         text not null,
  check (effective_to is null or effective_to >= effective_from),
  check (max_base > min_base)
);
insert into staff.sso_rules (effective_from, effective_to, min_base, max_base, employee_rate, source) values
 ('2026-01-01', '2028-12-31', 1650, 17500, 0.05, 'กฎกระทรวงกำหนดค่าจ้างขั้นต่ำและขั้นสูงฯ ม.33 พ.ศ. 2568 (มีผล 1 ม.ค. 2569) · อัตรา 5% ตามที่รายงาน · ม.46 ปัดเศษ'),
 ('2029-01-01', '2031-12-31', 1650, 20000, 0.05, 'กฎกระทรวงฯ พ.ศ. 2568 ช่วง 2572–2574 (อัตรา 5% ต้องตรวจซ้ำเมื่อถึงเวลา)'),
 ('2032-01-01', null, 1650, 23000, 0.05, 'กฎกระทรวงฯ พ.ศ. 2568 ตั้งแต่ 2575 (อัตรา 5% ต้องตรวจซ้ำเมื่อถึงเวลา)');
create trigger audit after insert or update or delete on staff.sso_rules for each row execute function staff.write_audit();

create table staff.fund_settings (
  id              uuid primary key default gen_random_uuid(),
  effective_from  date not null unique check (effective_from >= '2027-01-01'),  -- collection starts 1 Jan 2570
  employee_rate   numeric(6, 4) check (employee_rate >= 0 and employee_rate <= 0.05),
  employer_rate   numeric(6, 4) check (employer_rate >= 0 and employer_rate <= 0.05),
  base_note       text,           -- which items count as wage for the fund
  rounding        text,
  remittance      text,
  sources         text not null,
  enabled         boolean not null default false,
  confirmed_note  text,
  updated_at      timestamptz not null default now(),
  check (not enabled or (employee_rate is not null and employer_rate is not null and rounding is not null
         and remittance is not null and length(trim(coalesce(confirmed_note, ''))) >= 5))
);
insert into staff.fund_settings (effective_from, employee_rate, employer_rate, base_note, remittance, sources) values
 ('2027-01-01', 0.0025, 0.0025,
  'บัญชียืนยัน: ค่าแรง/เงินเดือน + เบี้ยเลี้ยง + ค่าทักษะ · รอยืนยัน: OT ค่าโทรศัพท์ ค่าสกปรก ค่าตำแหน่ง ค่าเซฟตี้ เบี้ยขยัน · ไม่ใช้เพดานฐานประกันสังคม',
  'ภายในวันที่ 15 ของเดือนถัดจากเดือนที่หักเงินสะสม (ยอดหัก ม.ค. 2570 นำส่งภายใน 15 ก.พ. 2570)',
  'อัตรา: กฎกระทรวงกำหนดอัตราเงินสะสมและเงินสมทบเข้ากองทุนสงเคราะห์ลูกจ้าง พ.ศ. 2569 https://ratchakitcha.soc.go.th/documents/135735.pdf (1 ม.ค. 2570–31 ธ.ค. 2574 ฝ่ายละ 0.25%) · การนำส่ง: https://ratchakitcha.soc.go.th/documents/51462.pdf (ต้องตรวจประกาศแก้ไขที่มีผลร่วมด้วย) · เริ่มเก็บ 1 ม.ค. 2570 ตาม พ.ร.ฎ. 2569'),
 ('2032-01-01', 0.0050, 0.0050,
  'เหมือนแถว 2027-01-01',
  'ภายในวันที่ 15 ของเดือนถัดจากเดือนที่หักเงินสะสม',
  'กฎกระทรวงฯ พ.ศ. 2569 https://ratchakitcha.soc.go.th/documents/135735.pdf ตั้งแต่ 1 ม.ค. 2575 ฝ่ายละ 0.50% (ไม่ใช้วันที่ 1 ต.ค. 2574 ตามภาพประชาสัมพันธ์เดิม)');
create trigger touch before update on staff.fund_settings for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.fund_settings for each row execute function staff.write_audit();

-- ---------------------------------------------------------------------------
-- 5. Period workflow: work period, pay date and SSO month are separate
-- ---------------------------------------------------------------------------
alter table staff.pay_periods
  -- Company reporting month (26 prev-10 + 11-25 cycle). NOT the statutory SSO filing month.
  add column company_report_month           date check (company_report_month is null or company_report_month = date_trunc('month', company_report_month)::date),
  add column company_report_month_confirmed boolean not null default false,
  -- Statutory SSO month (month of the contribution filing). Set only when the accountant confirms it, never copied automatically.
  add column statutory_sso_month   date check (statutory_sso_month is null or statutory_sso_month = date_trunc('month', statutory_sso_month)::date),
  add column statutory_sso_note    text,
  add column statutory_confirmed_by uuid references staff.employees (id),
  add column statutory_confirmed_at timestamptz,
  add column payroll_status      text not null default 'draft'
             check (payroll_status in ('draft', 'reviewed', 'closed', 'paid')),
  add column reviewed_at timestamptz, add column reviewed_by uuid references staff.employees (id),
  add column closed_at   timestamptz, add column closed_by   uuid references staff.employees (id),
  add check (not company_report_month_confirmed or company_report_month is not null),
  add check ((statutory_sso_month is null) = (statutory_confirmed_at is null)),
  add check (statutory_sso_month is null or length(trim(coalesce(statutory_sso_note, ''))) >= 5);
-- Internal deadline to send the company report to the accountant (company rule: by the 5th of the next month),
-- and the statutory remittance due date (15th of the month after the STATUTORY month; empty until confirmed).
alter table staff.pay_periods
  add column company_report_due  date generated always as ((company_report_month + interval '1 month 4 days')::date) stored,
  add column statutory_remit_due date generated always as ((statutory_sso_month + interval '1 month 14 days')::date) stored;

-- Company rule confirmed 12 Dec 2026: reporting month M = period 26 of M-1 .. 10 of M + period 11 .. 25 of M,
-- i.e. the month in which the work period ENDS. Used for the company report only.
create function staff.company_report_month_of(p_end date) returns date
language sql immutable set search_path = '' as $$ select date_trunc('month', p_end)::date $$;

create function staff.default_report_month() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.company_report_month is null then new.company_report_month := staff.company_report_month_of(new.end_date); end if;
  return new;
end
$$;
create trigger default_report_month before insert on staff.pay_periods for each row execute function staff.default_report_month();
update staff.pay_periods set company_report_month = staff.company_report_month_of(end_date) where company_report_month is null;

create table staff.payroll_period_events (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  actor      uuid references staff.employees (id) default staff.current_employee_id(),
  period_id  uuid not null references staff.pay_periods (id),
  employee_id uuid references staff.employees (id),
  action     text not null,
  note       text,
  data       jsonb
);
create trigger append_only before update or delete on staff.payroll_period_events
  for each row execute function staff.block_change();

-- ---------------------------------------------------------------------------
-- 6. Day status (needed for the diligence bonus; HR-confirmed only)
-- ---------------------------------------------------------------------------
create table staff.day_statuses (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references staff.employees (id),
  work_date   date not null,
  status      text not null check (status in ('worked', 'absent', 'leave', 'holiday', 'rest_day', 'forgot_scan', 'pending_fix')),
  leave_type  text,
  note        text,
  confirmed_by uuid references staff.employees (id) default staff.current_employee_id(),
  updated_at  timestamptz not null default now(),
  unique (employee_id, work_date),
  check ((status = 'leave') = (leave_type is not null))
);
create trigger touch before update on staff.day_statuses for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.day_statuses for each row execute function staff.write_audit();

-- ---------------------------------------------------------------------------
-- 7. Worksheet: inputs (units) and lines (amounts)
-- ---------------------------------------------------------------------------
create table staff.payroll_inputs (
  id                  uuid primary key default gen_random_uuid(),
  period_id           uuid not null references staff.pay_periods (id),
  employee_id         uuid not null references staff.employees (id),
  days_worked         numeric(5, 2) not null default 0 check (days_worked >= 0),
  paid_holiday_days   numeric(5, 2) not null default 0 check (paid_holiday_days >= 0),
  paid_leave_days     numeric(5, 2) not null default 0 check (paid_leave_days >= 0),
  unpaid_days         numeric(5, 2) not null default 0 check (unpaid_days >= 0),
  -- Monthly staff: approved and checked unpaid leave in REAL hours (morning 08:30-12:00 = 3.5, afternoon 13:00-17:30 = 4.5).
  unpaid_leave_hours  numeric(6, 2) not null default 0 check (unpaid_leave_hours >= 0),
  ot_hours            numeric(6, 2) not null default 0 check (ot_hours >= 0),
  holiday_work_hours  numeric(6, 2) not null default 0 check (holiday_work_hours >= 0),
  holiday_ot_hours    numeric(6, 2) not null default 0 check (holiday_ot_hours >= 0),
  attendance_checked  boolean not null default false,
  note                text,
  updated_at          timestamptz not null default now(),
  updated_by          uuid references staff.employees (id) default staff.current_employee_id(),
  unique (period_id, employee_id)
);
create trigger touch before update on staff.payroll_inputs for each row execute function staff.touch_updated_at();
create trigger audit after insert or update or delete on staff.payroll_inputs for each row execute function staff.write_audit();

create table staff.payroll_lines (
  id            uuid primary key default gen_random_uuid(),
  period_id     uuid not null references staff.pay_periods (id),
  employee_id   uuid not null references staff.employees (id),
  item_code     text not null references staff.pay_items (code),
  source        text not null check (source in ('calc', 'manual', 'register')),
  formula_code  text references staff.formula_rules (code),
  quantity      numeric(10, 2),
  rate          numeric(14, 4),
  amount        numeric(12, 2) not null check (amount >= 0),
  register_id   uuid,             -- loan / advance / snack purchase / diligence result
  note          text,
  -- Suggested figure (formula not yet approved for real money) kept apart from the approved amount above.
  suggested_amount  numeric(12, 2) check (suggested_amount is null or suggested_amount >= 0),
  suggested_formula text references staff.formula_rules (code),
  -- A manually entered (verified) amount must say who checked it, when, why and against what evidence.
  review_reason text,
  evidence_ref  text,
  reviewed_by   uuid references staff.employees (id),
  reviewed_at   timestamptz,
  updated_at    timestamptz not null default now(),
  updated_by    uuid references staff.employees (id) default staff.current_employee_id(),
  check ((source = 'calc') = (formula_code is not null)),
  check ((source = 'register') = (register_id is not null)),
  check (source <> 'manual' or (length(trim(coalesce(review_reason, ''))) >= 5
                                and length(trim(coalesce(evidence_ref, ''))) >= 2 and reviewed_at is not null)),
  check (source = 'manual' or (suggested_amount is null and suggested_formula is null))
);
create unique index payroll_lines_plain on staff.payroll_lines (period_id, employee_id, item_code) where register_id is null;
create unique index payroll_lines_register on staff.payroll_lines (period_id, item_code, register_id) where register_id is not null;
create index on staff.payroll_lines (employee_id);
create trigger audit after insert or update or delete on staff.payroll_lines for each row execute function staff.write_audit();

-- ---------------------------------------------------------------------------
-- 8. Registers: loans, advances, water/snacks, one append-only debt ledger
-- ---------------------------------------------------------------------------
create table staff.loans (
  id                 uuid primary key default gen_random_uuid(),
  contract_no        text not null unique check (length(trim(contract_no)) > 0),
  employee_id        uuid not null references staff.employees (id),
  principal          numeric(12, 2) not null check (principal > 0),
  installment_amount numeric(12, 2) not null check (installment_amount > 0),
  installments       integer not null check (installments between 1 and 240),
  interest_note      text not null default 'ไม่คิดดอกเบี้ย',
  consent_note       text not null check (length(trim(consent_note)) >= 3),  -- evidence of written consent (LPA s.76/77)
  consent_doc_path   text,
  approved_on        date not null,
  opening_balance    numeric(12, 2) check (opening_balance >= 0),  -- legacy contract carried in
  opening_paid_installments integer check (opening_paid_installments >= 0),
  opening_ref_date   date,
  status             text not null default 'active' check (status in ('active', 'suspended', 'closed')),
  note               text,
  created_by         uuid references staff.employees (id) default staff.current_employee_id(),
  created_at         timestamptz not null default now(),
  check ((opening_balance is null) = (opening_ref_date is null))
);
create table staff.advances (
  id               uuid primary key default gen_random_uuid(),
  doc_no           text not null unique,
  employee_id      uuid not null references staff.employees (id),
  advanced_on      date not null,
  amount           numeric(12, 2) not null check (amount > 0),
  deduct_period_id uuid references staff.pay_periods (id),
  note             text,
  created_by       uuid references staff.employees (id) default staff.current_employee_id(),
  created_at       timestamptz not null default now()
);
create table staff.snack_purchases (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references staff.employees (id),
  bought_on   date not null,
  description text not null,
  amount      numeric(12, 2) not null check (amount > 0),
  note        text,
  created_by  uuid references staff.employees (id) default staff.current_employee_id(),
  created_at  timestamptz not null default now()
);
create table staff.debt_ledger (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor       uuid references staff.employees (id) default staff.current_employee_id(),
  kind        text not null check (kind in ('loan', 'advance', 'snack')),
  employee_id uuid not null references staff.employees (id),
  ref_id      uuid not null,      -- loans.id / advances.id / snack_purchases.id
  entry       text not null check (entry in ('issue', 'opening', 'deduction', 'cash_repayment', 'adjustment', 'reversal')),
  amount      numeric(12, 2) not null check (amount <> 0),  -- + increases the debt, - reduces it
  payment_id  uuid,
  line_id     uuid,
  reverses    bigint references staff.debt_ledger (id),
  note        text
);
create index on staff.debt_ledger (kind, ref_id);
create unique index debt_ledger_one_cut on staff.debt_ledger (line_id, payment_id) where entry = 'deduction';
create unique index debt_ledger_one_reversal on staff.debt_ledger (reverses) where reverses is not null;
create trigger append_only before update or delete on staff.debt_ledger for each row execute function staff.block_change();


create function staff.debt_issue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'loans' then
    if new.opening_balance is not null then
      if new.opening_balance > 0 then
        insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, note)
        values ('loan', new.employee_id, new.id, 'opening', new.opening_balance,
                format('ยอดยกมา ณ %s', new.opening_ref_date));
      end if;
    else
      insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, note)
      values ('loan', new.employee_id, new.id, 'issue', new.principal, 'จ่ายเงินกู้ตามสัญญา ' || new.contract_no);
    end if;
  elsif tg_table_name = 'advances' then
    insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, note)
    values ('advance', new.employee_id, new.id, 'issue', new.amount, 'เงินเบิก ' || new.doc_no);
  else
    insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, note)
    values ('snack', new.employee_id, new.id, 'issue', new.amount, new.description);
  end if;
  return new;
end
$$;
create trigger issue after insert on staff.loans for each row execute function staff.debt_issue();
create trigger issue after insert on staff.advances for each row execute function staff.debt_issue();
create trigger issue after insert on staff.snack_purchases for each row execute function staff.debt_issue();

-- Register rows are never deleted; amounts/owner never change after creation (corrections = ledger entries).
create function staff.register_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'register entries are never deleted; add an adjustment instead' using errcode = '42501';
  end if;
  if new.employee_id is distinct from old.employee_id
     or (tg_table_name = 'loans' and (new.principal, new.opening_balance) is distinct from (old.principal, old.opening_balance))
     or (tg_table_name <> 'loans' and new.amount is distinct from old.amount) then
    raise exception 'amount and employee of a register entry cannot change; add an adjustment instead' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger guard before update or delete on staff.loans for each row execute function staff.register_guard();
create trigger guard before update or delete on staff.advances for each row execute function staff.register_guard();
create trigger guard before update or delete on staff.snack_purchases for each row execute function staff.register_guard();
create trigger audit after insert or update on staff.loans for each row execute function staff.write_audit();
create trigger audit after insert or update on staff.advances for each row execute function staff.write_audit();
create trigger audit after insert or update on staff.snack_purchases for each row execute function staff.write_audit();

create function staff.debt_balance(p_kind text, p_ref uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(amount), 0) from staff.debt_ledger where kind = p_kind and ref_id = p_ref
$$;

create view staff.loan_status with (security_invoker = true) as
  select l.*,
    staff.debt_balance('loan', l.id) as balance,
    coalesce(l.opening_paid_installments, 0) + (
      select count(*) from staff.debt_ledger d
      where d.kind = 'loan' and d.ref_id = l.id and d.entry = 'deduction'
        and not exists (select 1 from staff.debt_ledger r where r.reverses = d.id)) as paid_installments
  from staff.loans l;

-- ---------------------------------------------------------------------------
-- 9. Diligence bonus (เบี้ยขยันขั้นบันได) — confirmed rules, versioned
-- ---------------------------------------------------------------------------
create table staff.diligence_rules (
  id             uuid primary key default gen_random_uuid(),
  effective_from date not null unique,   -- applies to evaluation rounds whose month starts on/after this date
  tier1          numeric(10, 2) not null check (tier1 >= 0),
  tier2          numeric(10, 2) not null check (tier2 >= 0),
  tier3          numeric(10, 2) not null check (tier3 >= 0),
  note           text,
  created_by     uuid references staff.employees (id) default staff.current_employee_id(),
  created_at     timestamptz not null default now()
);
insert into staff.diligence_rules (effective_from, tier1, tier2, tier3, note)
values ('2026-01-01', 500, 750, 1000, 'กติกาที่ผู้ใช้ยืนยัน 12 ธ.ค. 2569 (วันเริ่มใช้แก้ได้โดยเพิ่มเวอร์ชันใหม่)');
create trigger append_only before update or delete on staff.diligence_rules for each row execute function staff.block_change();

-- Consecutive passed rounds before the system started, with the reference round and who entered it.
create table staff.diligence_openings (
  id           uuid primary key default gen_random_uuid(),
  employee_id  uuid not null unique references staff.employees (id),
  streak       integer not null check (streak >= 0),
  as_of_round  date not null check (as_of_round = date_trunc('month', as_of_round)::date),  -- last round counted
  note         text not null check (length(trim(note)) >= 3),
  entered_by   uuid references staff.employees (id) default staff.current_employee_id(),
  entered_at   timestamptz not null default now()
);
create trigger audit after insert or update or delete on staff.diligence_openings for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.diligence_openings for each row execute function staff.block_change();

-- round_month = M: period 1 = 26 of M-1 .. 10 of M, period 2 = 11 .. 25 of M, paid once on the 1st of M+1.
create table staff.diligence_results (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references staff.employees (id),
  round_month    date not null check (round_month = date_trunc('month', round_month)::date),
  period1_status text not null check (period1_status in ('pass', 'absent', 'pending')),
  period2_status text not null check (period2_status in ('pass', 'absent', 'pending')),
  result         text not null check (result in ('pass', 'fail', 'pending', 'needs_decision')),
  streak_before  integer check (streak_before >= 0),
  streak_after   integer check (streak_after >= 0),
  amount         numeric(10, 2) check (amount >= 0),
  rule_id        uuid references staff.diligence_rules (id),
  reasons        jsonb not null default '[]',
  status         text not null default 'current' check (status in ('current', 'superseded')),
  needs_review   boolean not null default false,
  note           text,
  created_by     uuid references staff.employees (id) default staff.current_employee_id(),
  created_at     timestamptz not null default now(),
  check (result <> 'pass' or (amount is not null and streak_after >= 1)),
  check (result <> 'fail' or (streak_after = 0 and coalesce(amount, 0) = 0)),
  check (result not in ('pending', 'needs_decision') or amount is null)
);
create unique index diligence_one_current on staff.diligence_results (employee_id, round_month) where status = 'current';
create trigger audit after insert or update on staff.diligence_results for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.diligence_results for each row execute function staff.block_change();

-- ---------------------------------------------------------------------------
-- 10. Payments (confirm = debts are cut; cancel = reversal entries, history kept)
-- ---------------------------------------------------------------------------
create table staff.payroll_payments (
  id              uuid primary key default gen_random_uuid(),
  period_id       uuid not null references staff.pay_periods (id),
  employee_id     uuid not null references staff.employees (id),
  net_due         numeric(12, 2) not null,
  paid_amount     numeric(12, 2) not null check (paid_amount >= 0),
  difference      numeric(12, 2) generated always as (net_due - paid_amount) stored,
  method          text not null check (method in ('transfer', 'cash')),
  reference       text,
  paid_on         date not null,
  status          text not null default 'paid' check (status in ('paid', 'reversed')),
  reversed_at     timestamptz,
  reversal_reason text,
  difference_note text,            -- how a difference was settled (e.g. carried to the next period)
  created_by      uuid references staff.employees (id) default staff.current_employee_id(),
  created_at      timestamptz not null default now(),
  check ((status = 'reversed') = (reversed_at is not null)),
  check (status <> 'reversed' or length(trim(coalesce(reversal_reason, ''))) >= 5)
);
create unique index payroll_payments_one_active on staff.payroll_payments (period_id, employee_id) where status = 'paid';
create function staff.payment_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'payments are never deleted; cancel with a reversal' using errcode = '42501';
  end if;
  if (to_jsonb(new) - 'status' - 'reversed_at' - 'reversal_reason' - 'difference_note' - 'difference')
     <> (to_jsonb(old) - 'status' - 'reversed_at' - 'reversal_reason' - 'difference_note' - 'difference')
     or (old.status = 'reversed' and new.status <> 'reversed') then
    raise exception 'a payment can only be reversed or annotated' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger guard before update or delete on staff.payroll_payments for each row execute function staff.payment_guard();
create trigger audit after insert or update on staff.payroll_payments for each row execute function staff.write_audit();

-- ---------------------------------------------------------------------------
-- 11. Legacy imports: old payroll history and opening balances (stored as approved)
-- ---------------------------------------------------------------------------
create table staff.legacy_imports (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('employees', 'rates', 'payroll_history', 'ytd_openings', 'diligence_openings')),
  file_name    text not null,
  file_sha256  text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  row_count    integer not null,
  totals       jsonb,
  imported_by  uuid references staff.employees (id) default staff.current_employee_id(),
  imported_at  timestamptz not null default now(),
  unique (kind, file_sha256)
);
create trigger no_delete before delete on staff.legacy_imports for each row execute function staff.block_change();
-- The import function fills row_count/totals once, at the end of the same transaction.
create function staff.legacy_import_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.totals is not null or (to_jsonb(new) - 'row_count' - 'totals') <> (to_jsonb(old) - 'row_count' - 'totals') then
    raise exception 'import records are append-only' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger append_only before update on staff.legacy_imports for each row execute function staff.legacy_import_guard();

create table staff.payroll_history (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references staff.employees (id),
  period_label    text not null,
  start_date      date not null,
  end_date        date not null,
  pay_date        date not null,
  sso_month       date check (sso_month is null or sso_month = date_trunc('month', sso_month)::date),
  gross_income    numeric(12, 2) not null check (gross_income >= 0),
  sso_base        numeric(12, 2) check (sso_base >= 0),
  sso             numeric(12, 2) not null default 0 check (sso >= 0),
  tax             numeric(12, 2) not null default 0 check (tax >= 0),
  fund_employee   numeric(12, 2) not null default 0 check (fund_employee >= 0),
  other_deductions numeric(12, 2) not null default 0 check (other_deductions >= 0),
  net_pay         numeric(12, 2) not null,
  items           jsonb not null default '{}',
  import_id       uuid not null references staff.legacy_imports (id),
  unique (employee_id, start_date, end_date),
  check (end_date >= start_date),
  check (net_pay = gross_income - sso - tax - fund_employee - other_deductions)
);
create trigger append_only before update or delete on staff.payroll_history for each row execute function staff.block_change();

create table staff.ytd_openings (
  id            uuid primary key default gen_random_uuid(),
  employee_id   uuid not null references staff.employees (id),
  tax_year      integer not null check (tax_year between 2000 and 2100),   -- Gregorian year
  as_of         date not null,       -- totals include every payment up to and including this date
  income        numeric(12, 2) not null default 0 check (income >= 0),
  sso           numeric(12, 2) not null default 0 check (sso >= 0),
  tax           numeric(12, 2) not null default 0 check (tax >= 0),
  fund_employee numeric(12, 2) not null default 0 check (fund_employee >= 0),
  import_id     uuid references staff.legacy_imports (id),
  note          text,
  unique (employee_id, tax_year),
  check (extract(year from as_of) = tax_year)
);
create trigger append_only before update or delete on staff.ytd_openings for each row execute function staff.block_change();

-- Year-to-date by PAY DATE: opening (up to as_of) + legacy history after as_of + confirmed payments in the system.
create view staff.payroll_ytd with (security_invoker = true) as
with sys as (
  select pay.employee_id, extract(year from pp.pay_date)::int as tax_year,
    sum(case when i.kind = 'income' then l.amount else 0 end) as income,
    sum(case when l.item_code = 'SSO' then l.amount else 0 end) as sso,
    sum(case when l.item_code = 'TAX' then l.amount else 0 end) as tax,
    sum(case when l.item_code = 'FUND_EMPLOYEE' then l.amount else 0 end) as fund_employee
  from staff.payroll_payments pay
  join staff.pay_periods pp on pp.id = pay.period_id
  join staff.payroll_lines l on l.period_id = pay.period_id and l.employee_id = pay.employee_id
  join staff.pay_items i on i.code = l.item_code
  where pay.status = 'paid' and pp.pay_date is not null
  group by 1, 2
), hist as (
  select h.employee_id, extract(year from h.pay_date)::int as tax_year,
    sum(h.gross_income) as income, sum(h.sso) as sso, sum(h.tax) as tax, sum(h.fund_employee) as fund_employee
  from staff.payroll_history h
  where not exists (select 1 from staff.ytd_openings o where o.employee_id = h.employee_id
                    and o.tax_year = extract(year from h.pay_date) and h.pay_date <= o.as_of)
  group by 1, 2
), op as (
  select employee_id, tax_year, income, sso, tax, fund_employee from staff.ytd_openings
)
select employee_id, tax_year, sum(income) as income, sum(sso) as sso, sum(tax) as tax, sum(fund_employee) as fund_employee
from (select * from sys union all select * from hist union all select * from op) u
group by 1, 2;

-- ---------------------------------------------------------------------------
-- 12. RLS: everything here is visible to payroll users only (admin or can_payroll)
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['formula_rules', 'pay_items', 'payroll_profiles', 'pay_rates', 'sso_rules', 'fund_settings',
    'payroll_period_events', 'payroll_inputs', 'payroll_lines', 'loans', 'advances', 'snack_purchases', 'debt_ledger',
    'diligence_rules', 'diligence_openings', 'diligence_results', 'payroll_payments', 'legacy_imports',
    'payroll_history', 'ytd_openings'] loop
    execute format('alter table staff.%I enable row level security', t);
    execute format('create policy payroll_read on staff.%I for select to authenticated using (staff.is_payroll())', t);
    execute format('grant select on staff.%I to authenticated', t);
    execute format('grant all on staff.%I to service_role', t);
  end loop;
end
$$;
-- Day statuses: HR and payroll read/write (HR confirms absences).
alter table staff.day_statuses enable row level security;
create policy day_read on staff.day_statuses for select to authenticated using (staff.is_payroll() or staff.is_hr());
create policy day_write on staff.day_statuses for insert to authenticated with check (staff.is_payroll() or staff.is_hr());
create policy day_update on staff.day_statuses for update to authenticated
  using (staff.is_payroll() or staff.is_hr()) with check (staff.is_payroll() or staff.is_hr());
grant select, insert, update (employee_id, work_date, status, leave_type, note) on staff.day_statuses to authenticated;
grant all on staff.day_statuses to service_role;

-- Direct writes allowed to payroll (everything else goes through the functions below).
create policy payroll_insert on staff.payroll_profiles for insert to authenticated with check (staff.is_payroll());
create policy payroll_update on staff.payroll_profiles for update to authenticated using (staff.is_payroll()) with check (staff.is_payroll());
grant update (pay_group, pay_basis, rest_weekdays, holiday_pay_entitled, sso_mode, tax_mode, fund_mode,
  diligence_mode, payment_method, confirmed_note) on staff.payroll_profiles to authenticated;
grant insert (employee_id, pay_group, pay_basis, rest_weekdays, holiday_pay_entitled, sso_mode, tax_mode, fund_mode,
  diligence_mode, payment_method, confirmed_note) on staff.payroll_profiles to authenticated;
create policy payroll_insert on staff.pay_rates for insert to authenticated with check (staff.is_payroll());
grant insert (employee_id, effective_from, monthly_salary, daily_wage, allowance_per_day, skill_per_day, dirty_amount,
  position_amount, safety_amount, extras_total_w, tuv_basis, source) on staff.pay_rates to authenticated;
create policy payroll_insert on staff.loans for insert to authenticated with check (staff.is_payroll());
create policy payroll_update on staff.loans for update to authenticated using (staff.is_payroll()) with check (staff.is_payroll());
grant insert (contract_no, employee_id, principal, installment_amount, installments, interest_note, consent_note,
  consent_doc_path, approved_on, opening_balance, opening_paid_installments, opening_ref_date, note) on staff.loans to authenticated;
grant update (status, note, consent_doc_path, installment_amount) on staff.loans to authenticated;
create policy payroll_insert on staff.advances for insert to authenticated with check (staff.is_payroll());
create policy payroll_update on staff.advances for update to authenticated using (staff.is_payroll()) with check (staff.is_payroll());
grant insert (doc_no, employee_id, advanced_on, amount, deduct_period_id, note) on staff.advances to authenticated;
grant update (deduct_period_id, note) on staff.advances to authenticated;
create policy payroll_insert on staff.snack_purchases for insert to authenticated with check (staff.is_payroll());
grant insert (employee_id, bought_on, description, amount, note) on staff.snack_purchases to authenticated;
create policy payroll_insert on staff.diligence_openings for insert to authenticated with check (staff.is_payroll());
create policy payroll_update on staff.diligence_openings for update to authenticated using (staff.is_payroll()) with check (staff.is_payroll());
grant insert (employee_id, streak, as_of_round, note), update (streak, as_of_round, note) on staff.diligence_openings to authenticated;
create policy admin_insert on staff.diligence_rules for insert to authenticated with check (staff.my_role() = 'admin');
grant insert (effective_from, tier1, tier2, tier3, note) on staff.diligence_rules to authenticated;
create policy admin_update on staff.pay_items for update to authenticated using (staff.my_role() = 'admin') with check (staff.my_role() = 'admin');
grant update (name, in_ot_base, in_sso_base, taxable, in_fund_base, condition_note, active) on staff.pay_items to authenticated;
create policy admin_write on staff.fund_settings for update to authenticated using (staff.my_role() = 'admin') with check (staff.my_role() = 'admin');
grant update (employee_rate, employer_rate, base_note, rounding, remittance, sources, enabled, confirmed_note) on staff.fund_settings to authenticated;
-- Period SSO month / workflow columns change only through the functions below.

-- ---------------------------------------------------------------------------
-- 13. Functions
-- ---------------------------------------------------------------------------
create function staff.require_payroll() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not staff.is_payroll() then
    raise exception 'only payroll users may do this' using errcode = '42501';
  end if;
end
$$;

-- Payroll needs employment dates (mid-period joins, diligence rounds) but still no access to the register itself.
create function staff.payroll_people()
returns table (id uuid, employee_code text, full_name text, department text, active boolean, hired_on date, left_on date)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform staff.require_payroll();
  return query select e.id, e.employee_code, e.full_name, e.department, e.active, e.hired_on, e.left_on
               from staff.employees e order by e.employee_code;
end
$$;

create function staff.log_payroll(p_period uuid, p_employee uuid, p_action text, p_note text, p_data jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into staff.payroll_period_events (period_id, employee_id, action, note, data)
  values (p_period, p_employee, p_action, p_note, p_data)
$$;

-- Transaction-scoped lock per register entry (loan / advance / snack purchase) or per diligence round.
-- Every path that reserves (save), cuts (confirm payment), restores (reversal) or repays the same debt takes
-- this lock BEFORE reading the balance, so two requests can never both pass on the same old balance.
create function staff.lock_register(p_key text) returns void
language plpgsql volatile set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('staff.register:' || p_key, 0));
end
$$;

-- Amount of a register entry already put on lines of OTHER periods whose payment is not yet confirmed.
create function staff.register_pending(p_register uuid, p_except_period uuid) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(l.amount), 0) from staff.payroll_lines l
  where l.register_id = p_register and l.period_id is distinct from p_except_period
    and not exists (select 1 from staff.payroll_payments p where p.period_id = l.period_id
                    and p.employee_id = l.employee_id and p.status = 'paid')
$$;

create function staff.check_register_line(p_kind text, p_register uuid, p_employee uuid, p_period staff.pay_periods,
                                          p_amount numeric) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_emp uuid;
  v_bal numeric;
  v_res staff.diligence_results;
begin
  if p_kind = 'loan' then
    select employee_id into v_emp from staff.loans where id = p_register and status = 'active';
    if not found then raise exception 'ไม่พบสัญญาเงินกู้ที่ยังผ่อนอยู่'; end if;
  elsif p_kind = 'advance' then
    select employee_id into v_emp from staff.advances where id = p_register;
  elsif p_kind = 'snack' then
    select employee_id into v_emp from staff.snack_purchases where id = p_register;
  elsif p_kind = 'diligence' then
    select * into v_res from staff.diligence_results where id = p_register;
    v_emp := v_res.employee_id;
  end if;
  if v_emp is null or v_emp <> p_employee then
    raise exception 'รายการทะเบียนนี้ไม่ใช่ของพนักงานคนนี้';
  end if;
  -- Lock first; the reads below run as new statements and see what a concurrent request committed.
  if p_kind = 'diligence' then
    perform staff.lock_register('diligence:' || v_res.employee_id || ':' || v_res.round_month);
    select * into v_res from staff.diligence_results where id = p_register;
  else
    perform staff.lock_register(p_register::text);
  end if;

  if p_kind = 'diligence' then
    if v_res.status <> 'current' or v_res.result <> 'pass' or v_res.amount is distinct from p_amount then
      raise exception 'เบี้ยขยันต้องตรงกับผลประเมินล่าสุดที่ผ่านเกณฑ์';
    end if;
    -- Paid once, in the period ending on the 25th of the round month (paid on the 1st of the next month).
    if p_period.end_date <> v_res.round_month + 24 then
      raise exception 'เบี้ยขยันรอบ % จ่ายได้เฉพาะงวดที่สิ้นสุดวันที่ 25 ของเดือนนั้น', to_char(v_res.round_month, 'YYYY-MM');
    end if;
    if exists (select 1 from staff.payroll_lines l join staff.diligence_results r on r.id = l.register_id
               where l.item_code = 'DILIGENCE' and r.employee_id = p_employee and r.round_month = v_res.round_month) then
      raise exception 'เบี้ยขยันรอบนี้อยู่ในงวดอื่นแล้ว (ห้ามจ่ายซ้ำ)';
    end if;
    return;
  end if;

  v_bal := staff.debt_balance(p_kind, p_register) - staff.register_pending(p_register, p_period.id);
  if p_amount > v_bal then
    raise exception 'ยอดหัก % เกินยอดคงเหลือที่ยังไม่ได้หัก %', p_amount, v_bal;
  end if;
end
$$;

-- Server-side recomputation of an enabled formula from the saved units and the rate sheet. A 'calc' line is
-- accepted only when its amount equals this; formulas without a server check here cannot be saved as 'calc'.
create function staff.expected_calc_amount(p_formula text, p_period staff.pay_periods, p_employee uuid, p_basis text)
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
    return round(coalesce(r.allowance_per_day, 0) * coalesce(i.days_worked, 0), 2);
  elsif p_formula = 'S_DAY' then
    return round(coalesce(r.skill_per_day, 0) * coalesce(i.days_worked, 0), 2);
  end if;
  return null;
end
$$;

-- Saves one employee's units and lines of a DRAFT period (replaces that employee's lines).
-- p_lines: [{item_code, source: calc|manual|register, formula_code?, quantity?, rate?, amount, register_id?, note?}]
create function staff.save_payroll_employee(p_period_id uuid, p_employee_id uuid, p_inputs jsonb, p_lines jsonb)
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
    unpaid_days, unpaid_leave_hours, ot_hours, holiday_work_hours, holiday_ot_hours, attendance_checked, note)
  values (p_period_id, p_employee_id,
    coalesce((p_inputs ->> 'days_worked')::numeric, 0), coalesce((p_inputs ->> 'paid_holiday_days')::numeric, 0),
    coalesce((p_inputs ->> 'paid_leave_days')::numeric, 0), coalesce((p_inputs ->> 'unpaid_days')::numeric, 0),
    coalesce((p_inputs ->> 'unpaid_leave_hours')::numeric, 0),
    coalesce((p_inputs ->> 'ot_hours')::numeric, 0), coalesce((p_inputs ->> 'holiday_work_hours')::numeric, 0),
    coalesce((p_inputs ->> 'holiday_ot_hours')::numeric, 0), coalesce((p_inputs ->> 'attendance_checked')::boolean, false),
    nullif(trim(p_inputs ->> 'note'), ''))
  on conflict (period_id, employee_id) do update set
    days_worked = excluded.days_worked, paid_holiday_days = excluded.paid_holiday_days,
    paid_leave_days = excluded.paid_leave_days, unpaid_days = excluded.unpaid_days,
    unpaid_leave_hours = excluded.unpaid_leave_hours, ot_hours = excluded.ot_hours,
    holiday_work_hours = excluded.holiday_work_hours, holiday_ot_hours = excluded.holiday_ot_hours,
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

create function staff.set_company_report_month(p_period_id uuid, p_month date, p_confirmed boolean)
returns staff.pay_periods
language plpgsql security definer set search_path = '' as $$
declare v staff.pay_periods;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id for update;
  if v.payroll_status <> 'draft' then raise exception 'เปลี่ยนเดือนรายงานได้เฉพาะงวดที่เป็นร่าง'; end if;
  if p_month is not null and date_trunc('month', p_month)::date <> staff.company_report_month_of(v.end_date) then
    raise exception 'เดือนรายงานบริษัทต้องเป็นเดือนที่งวดสิ้นสุด (%) ตามรอบที่บริษัทยืนยัน', to_char(staff.company_report_month_of(v.end_date), 'YYYY-MM');
  end if;
  update staff.pay_periods set company_report_month = date_trunc('month', p_month)::date,
    company_report_month_confirmed = coalesce(p_confirmed, false) and p_month is not null
  where id = p_period_id returning * into v;
  perform staff.log_payroll(p_period_id, null, 'company_report_month', null,
    jsonb_build_object('month', v.company_report_month, 'confirmed', v.company_report_month_confirmed));
  return v;
end
$$;

-- Statutory SSO month: entered only with the accountant's confirmation (who/when/reference). Never defaulted.
create function staff.set_statutory_sso_month(p_period_id uuid, p_month date, p_note text)
returns staff.pay_periods
language plpgsql security definer set search_path = '' as $$
declare v staff.pay_periods;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  if exists (select 1 from staff.sso_filings f where f.company_report_month = v.company_report_month) then
    raise exception 'รายงานนำส่งของเดือนนี้ยืนยันแล้ว แก้เดือนนำส่งไม่ได้';
  end if;
  if p_month is not null and length(trim(coalesce(p_note, ''))) < 5 then
    raise exception 'ต้องระบุว่าบัญชียืนยันอย่างไร (ผู้ยืนยัน วันที่ หรือเลขอ้างอิง)';
  end if;
  update staff.pay_periods set statutory_sso_month = date_trunc('month', p_month)::date,
    statutory_sso_note = case when p_month is null then null else trim(p_note) end,
    statutory_confirmed_by = case when p_month is null then null else staff.current_employee_id() end,
    statutory_confirmed_at = case when p_month is null then null else now() end
  where id = p_period_id returning * into v;
  perform staff.log_payroll(p_period_id, null, 'statutory_sso_month', p_note, jsonb_build_object('month', v.statutory_sso_month));
  return v;
end
$$;

-- Base and SSO already deducted in OTHER periods (and legacy history) of the same SSO month.
create function staff.payroll_sso_context(p_period_id uuid)
returns table (employee_id uuid, prev_base numeric, prev_sso numeric, open_periods text)
language plpgsql stable security definer set search_path = '' as $$
declare v staff.pay_periods;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id;
  if v.company_report_month is null then return; end if;
  return query
  with other as (
    select l.employee_id,
      sum(case when i.in_sso_base = 'yes' then l.amount else 0 end) as base,
      sum(case when l.item_code = 'SSO' then l.amount else 0 end) as sso,
      string_agg(distinct case when pp.payroll_status in ('draft', 'reviewed') then pp.name end, ', ') as open_p
    from staff.payroll_lines l
    join staff.pay_periods pp on pp.id = l.period_id
    join staff.pay_items i on i.code = l.item_code
    where pp.company_report_month = v.company_report_month and pp.id <> p_period_id
    group by l.employee_id
  ), hist as (
    select h.employee_id, sum(coalesce(h.sso_base, 0)) as base, sum(h.sso) as sso
    from staff.payroll_history h where h.sso_month = v.company_report_month group by h.employee_id
  )
  select coalesce(o.employee_id, h.employee_id), coalesce(o.base, 0) + coalesce(h.base, 0),
         coalesce(o.sso, 0) + coalesce(h.sso, 0), o.open_p
  from other o full join hist h on h.employee_id = o.employee_id;
end
$$;

-- Everything still open in a period. The period may be marked reviewed only when this returns no rows.
create function staff.payroll_period_issues(p_period_id uuid)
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
  -- Diligence is decided in the period ending on the 25th: every eligible person needs a settled result.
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
end
$$;

create function staff.set_payroll_status(p_period_id uuid, p_status text, p_note text default null)
returns staff.pay_periods
language plpgsql security definer set search_path = '' as $$
declare
  v staff.pay_periods;
  v_bad text;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id for update;
  if not found then raise exception 'pay period not found'; end if;
  if v.payroll_status = 'draft' and p_status = 'reviewed' then
    -- "Reviewed" is refused while ANY required item is still open (not just warned).
    select string_agg(coalesce(employee_code || ': ', '') || message, '; ' order by sort, employee_code) into v_bad
    from staff.payroll_period_issues(p_period_id);
    if v_bad is not null then
      raise exception 'ยังตรวจไม่ครบ: %', v_bad using errcode = '23514';
    end if;
    update staff.pay_periods set payroll_status = 'reviewed', reviewed_at = now(),
      reviewed_by = staff.current_employee_id() where id = p_period_id returning * into v;
  elsif v.payroll_status in ('reviewed', 'closed') and p_status = 'draft' then
    if length(trim(coalesce(p_note, ''))) < 5 then raise exception 'ต้องระบุเหตุผลอย่างน้อย 5 ตัวอักษร'; end if;
    if exists (select 1 from staff.payroll_payments where period_id = p_period_id and status = 'paid') then
      raise exception 'มีการยืนยันจ่ายแล้ว ย้อนงวดไม่ได้ ให้ยกเลิกการจ่ายก่อน หรือปรับในงวดถัดไป';
    end if;
    update staff.pay_periods set payroll_status = 'draft', reviewed_at = null, reviewed_by = null,
      closed_at = null, closed_by = null where id = p_period_id returning * into v;
  else
    raise exception 'เปลี่ยนสถานะจาก % เป็น % ไม่ได้', v.payroll_status, p_status;
  end if;
  perform staff.log_payroll(p_period_id, null, 'status_' || p_status, p_note, null);
  return v;
end
$$;

-- Thai short date, e.g. 1 ธ.ค. 2569 (Buddhist year).
create function staff.th_date(p date) returns text
language sql immutable set search_path = '' as $$
  select extract(day from p)::int || ' ' ||
    (array['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'])[extract(month from p)::int]
    || ' ' || (extract(year from p)::int + 543)
$$;

-- Closes a REVIEWED period: writes the slip drafts through staff.import_payslips (PR #6 flow).
create function staff.close_payroll_period(p_period_id uuid, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v      staff.pay_periods;
  v_rows jsonb;
  v_res  jsonb;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id for update;
  if v.payroll_status <> 'reviewed' then raise exception 'ต้องยืนยันตรวจแล้วก่อนปิดงวด'; end if;

  select jsonb_agg(r order by r ->> 'employee_code') into v_rows from (
    select jsonb_build_object(
      'row', row_number() over (order by e.employee_code),
      'employee_code', e.employee_code,
      'work_days', (select (i.days_worked + i.paid_holiday_days + i.paid_leave_days)::text
                    from staff.payroll_inputs i where i.period_id = p_period_id and i.employee_id = e.id),
      'ot_hours', (select (i.ot_hours + i.holiday_work_hours + i.holiday_ot_hours)::text
                   from staff.payroll_inputs i where i.period_id = p_period_id and i.employee_id = e.id),
      'base_pay', sum(l.amount) filter (where it.slip_field = 'base_pay')::text,
      'ot_pay', sum(l.amount) filter (where it.slip_field = 'ot_pay')::text,
      'allowance', sum(l.amount) filter (where it.slip_field = 'allowance')::text,
      'skill_pay', sum(l.amount) filter (where it.slip_field = 'skill_pay')::text,
      'extra_pay', sum(l.amount) filter (where it.slip_field = 'extra_pay')::text,
      'social_security', sum(l.amount) filter (where it.slip_field = 'social_security')::text,
      'tax', sum(l.amount) filter (where it.slip_field = 'tax')::text,
      'loan', sum(l.amount) filter (where it.slip_field = 'loan')::text,
      'other_deduction', sum(l.amount) filter (where it.slip_field = 'other_deduction')::text,
      'other_deduction_note', string_agg(it.name || ' ' || to_char(l.amount, 'FM999,999,990.00'), ' · ' order by it.sort)
                              filter (where it.slip_field = 'other_deduction'),
      'total_income', coalesce(sum(l.amount) filter (where it.kind = 'income'), 0)::text,
      'total_deduction', coalesce(sum(l.amount) filter (where it.kind = 'deduction'), 0)::text,
      'net_pay', (coalesce(sum(l.amount) filter (where it.kind = 'income'), 0)
                  - coalesce(sum(l.amount) filter (where it.kind = 'deduction'), 0))::text,
      'note', nullif(concat_ws(' · ',
                case when pr.pay_group = 'security_guard' then 'รอตรวจสูตรเฉพาะ รปภ. (ยอดที่ตรวจแล้ว)' end,
                (select string_agg('เบี้ยขยันรอบ ' || staff.th_date((r.round_month - interval '1 month' + interval '25 days')::date)
                          || '–' || staff.th_date(r.round_month + 24) || ' จ่าย ' || staff.th_date(v.pay_date), ', ')
                 from staff.payroll_lines dl join staff.diligence_results r on r.id = dl.register_id
                 where dl.period_id = p_period_id and dl.employee_id = e.id and dl.item_code = 'DILIGENCE')), '')
    ) as r
    from staff.payroll_lines l
    join staff.pay_items it on it.code = l.item_code
    join staff.employees e on e.id = l.employee_id
    join staff.payroll_profiles pr on pr.employee_id = l.employee_id
    where l.period_id = p_period_id
    group by e.id, e.employee_code, pr.pay_group
  ) s;

  v_res := staff.import_payslips(p_period_id, v_rows, 'worksheet: ' || v.name,
    encode(sha256(convert_to(v_rows::text, 'UTF8')), 'hex'), null, p_reason, false);
  if not coalesce((v_res ->> 'ok')::boolean, false) then
    raise exception 'ปิดงวดไม่ได้: %', (select string_agg(coalesce(x ->> 'field', '') || ' ' || (x ->> 'message'), '; ')
                                        from jsonb_array_elements(v_res -> 'errors') x);
  end if;
  update staff.pay_periods set payroll_status = 'closed', closed_at = now(), closed_by = staff.current_employee_id()
  where id = p_period_id;
  perform staff.log_payroll(p_period_id, null, 'close', p_reason, v_res -> 'summary');
  return v_res;
end
$$;

create function staff.confirm_payroll_payment(p_period_id uuid, p_employee_id uuid, p_paid_amount numeric,
  p_method text, p_reference text, p_paid_on date, p_difference_note text default null)
returns staff.payroll_payments
language plpgsql security definer set search_path = '' as $$
declare
  v      staff.pay_periods;
  v_net  numeric;
  v_pay  staff.payroll_payments;
  l      record;
  v_bal  numeric;
begin
  perform staff.require_payroll();
  select * into v from staff.pay_periods where id = p_period_id for update;
  if v.payroll_status not in ('closed', 'paid') then raise exception 'ต้องปิดงวดก่อนยืนยันจ่าย'; end if;
  select coalesce(sum(case when i.kind = 'income' then l2.amount when i.kind = 'deduction' then -l2.amount else 0 end), 0)
    into v_net from staff.payroll_lines l2 join staff.pay_items i on i.code = l2.item_code
  where l2.period_id = p_period_id and l2.employee_id = p_employee_id;
  if not exists (select 1 from staff.payroll_lines where period_id = p_period_id and employee_id = p_employee_id) then
    raise exception 'พนักงานคนนี้ไม่มีรายการในงวดนี้';
  end if;
  if exists (select 1 from staff.payroll_payments where period_id = p_period_id and employee_id = p_employee_id
             and status = 'paid') then
    raise exception 'ยืนยันจ่ายไปแล้ว (ห้ามจ่ายซ้ำ)';
  end if;
  if round(p_paid_amount, 2) <> p_paid_amount or p_paid_amount < 0 then raise exception 'ยอดจ่ายไม่ถูกต้อง'; end if;
  if p_paid_amount <> v_net and length(trim(coalesce(p_difference_note, ''))) < 3 then
    raise exception 'ยอดจ่าย % ไม่เท่ารับสุทธิ % ต้องบันทึกวิธีติดตามส่วนต่าง', p_paid_amount, v_net;
  end if;
  insert into staff.payroll_payments (period_id, employee_id, net_due, paid_amount, method, reference, paid_on, difference_note)
  values (p_period_id, p_employee_id, v_net, p_paid_amount, p_method, nullif(trim(p_reference), ''), p_paid_on,
          nullif(trim(p_difference_note), ''))
  returning * into v_pay;

  -- Debts are cut only now. Lock every debt of this payment first, in a fixed order (no deadlock), then read balances.
  perform staff.lock_register(x.register_id::text)
  from (select distinct pl.register_id from staff.payroll_lines pl join staff.pay_items it on it.code = pl.item_code
        where pl.period_id = p_period_id and pl.employee_id = p_employee_id
          and it.register_kind in ('loan', 'advance', 'snack') order by pl.register_id) x;
  for l in select pl.*, it.register_kind from staff.payroll_lines pl join staff.pay_items it on it.code = pl.item_code
           where pl.period_id = p_period_id and pl.employee_id = p_employee_id
             and it.register_kind in ('loan', 'advance', 'snack') loop
    v_bal := staff.debt_balance(l.register_kind, l.register_id);
    if l.amount > v_bal then
      raise exception 'ยอดหัก % เกินหนี้คงเหลือ % (มีการตัดหนี้ไปแล้วที่อื่น)', l.amount, v_bal;
    end if;
    if l.amount > 0 then
      insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, payment_id, line_id, note)
      values (l.register_kind, p_employee_id, l.register_id, 'deduction', -l.amount, v_pay.id, l.id,
              'หักเงินเดือนงวด ' || v.name);
    end if;
  end loop;

  if not exists (select 1 from (select distinct employee_id from staff.payroll_lines where period_id = p_period_id) x
                 where not exists (select 1 from staff.payroll_payments p where p.period_id = p_period_id
                                   and p.employee_id = x.employee_id and p.status = 'paid')) then
    update staff.pay_periods set payroll_status = 'paid' where id = p_period_id;
  end if;
  perform staff.log_payroll(p_period_id, p_employee_id, 'pay', p_difference_note, to_jsonb(v_pay));
  return v_pay;
end
$$;

create function staff.reverse_payroll_payment(p_payment_id uuid, p_reason text) returns staff.payroll_payments
language plpgsql security definer set search_path = '' as $$
declare
  v_pay staff.payroll_payments;
  d     staff.debt_ledger;
begin
  perform staff.require_payroll();
  select * into v_pay from staff.payroll_payments where id = p_payment_id;
  perform 1 from staff.pay_periods where id = v_pay.period_id for update;
  select * into v_pay from staff.payroll_payments where id = p_payment_id for update;
  if v_pay.status <> 'paid' then raise exception 'รายการนี้ยกเลิกไปแล้ว'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'ต้องระบุเหตุผลอย่างน้อย 5 ตัวอักษร'; end if;
  update staff.payroll_payments set status = 'reversed', reversed_at = now(), reversal_reason = trim(p_reason)
  where id = p_payment_id returning * into v_pay;
  perform staff.lock_register(x.ref_id::text)
  from (select distinct ref_id from staff.debt_ledger where payment_id = p_payment_id and entry = 'deduction' order by ref_id) x;
  for d in select * from staff.debt_ledger where payment_id = p_payment_id and entry = 'deduction' loop
    insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, payment_id, reverses, note)
    values (d.kind, d.employee_id, d.ref_id, 'reversal', -d.amount, p_payment_id, d.id, 'ยกเลิกการจ่าย: ' || trim(p_reason));
  end loop;
  update staff.pay_periods set payroll_status = 'closed' where id = v_pay.period_id and payroll_status = 'paid';
  perform staff.log_payroll(v_pay.period_id, v_pay.employee_id, 'reverse_payment', p_reason, to_jsonb(v_pay));
  return v_pay;
end
$$;

-- Cash repayment (+ amount reduces the debt) or a signed adjustment, always with a note.
create function staff.record_debt_entry(p_kind text, p_ref_id uuid, p_entry text, p_amount numeric, p_note text)
returns staff.debt_ledger
language plpgsql security definer set search_path = '' as $$
declare
  v_emp uuid;
  v_amt numeric;
  v     staff.debt_ledger;
begin
  perform staff.require_payroll();
  if p_entry not in ('cash_repayment', 'adjustment') then raise exception 'entry must be cash_repayment or adjustment'; end if;
  if length(trim(coalesce(p_note, ''))) < 3 then raise exception 'ต้องระบุหมายเหตุ'; end if;
  if p_kind = 'loan' then select employee_id into v_emp from staff.loans where id = p_ref_id;
  elsif p_kind = 'advance' then select employee_id into v_emp from staff.advances where id = p_ref_id;
  elsif p_kind = 'snack' then select employee_id into v_emp from staff.snack_purchases where id = p_ref_id;
  end if;
  if v_emp is null then raise exception 'ไม่พบรายการทะเบียน'; end if;
  perform staff.lock_register(p_ref_id::text);
  v_amt := case when p_entry = 'cash_repayment' then -abs(p_amount) else p_amount end;
  if v_amt = 0 then raise exception 'ยอดต้องไม่เป็นศูนย์'; end if;
  if staff.debt_balance(p_kind, p_ref_id) + v_amt < 0 then raise exception 'ยอดคงเหลือจะติดลบ'; end if;
  -- Amounts already reserved on unpaid payroll lines must stay covered.
  if staff.debt_balance(p_kind, p_ref_id) + v_amt < staff.register_pending(p_ref_id, null) then
    raise exception 'ยอดคงเหลือจะน้อยกว่ายอดที่จองหักในงวดที่ยังไม่ยืนยันจ่าย (%)', staff.register_pending(p_ref_id, null);
  end if;
  insert into staff.debt_ledger (kind, employee_id, ref_id, entry, amount, note)
  values (p_kind, v_emp, p_ref_id, p_entry, v_amt, trim(p_note)) returning * into v;
  return v;
end
$$;

-- ---------------------------------------------------------------------------
-- 14. Diligence bonus (เบี้ยขยัน) evaluation
-- Round M: period 1 = 26 of M-1 .. 10 of M, period 2 = 11 .. 25 of M; paid once in the period ending 25 of M.
-- Only an HR-confirmed 'absent' day disqualifies. A day with no status on a working day, or 'pending_fix',
-- makes the period pending ("รอตรวจสิทธิ") and nothing is cut or reset. Late and leave never disqualify here.
-- ---------------------------------------------------------------------------
create function staff.diligence_period_status(p_employee uuid, p_from date, p_to date, p_rest smallint[])
returns table (status text, reasons jsonb)
language sql stable security definer set search_path = '' as $$
  with days as (
    select d::date as day, s.status as st
    from generate_series(p_from, p_to, interval '1 day') d
    left join staff.day_statuses s on s.employee_id = p_employee and s.work_date = d::date
  ), r as (
    select
      array_agg(day order by day) filter (where st = 'absent') as absent,
      array_agg(day order by day) filter (where st = 'pending_fix'
        or (st is null and not extract(dow from day)::smallint = any (p_rest))) as pending
    from days
  )
  select case when absent is not null then 'absent' when pending is not null then 'pending' else 'pass' end,
    jsonb_strip_nulls(jsonb_build_object('absent_days', to_jsonb(absent), 'pending_days', to_jsonb(pending)))
  from r
$$;

create function staff.evaluate_diligence(p_employee_id uuid, p_round_month date, p_note text default null)
returns staff.diligence_results
language plpgsql security definer set search_path = '' as $$
declare
  v_round  date := date_trunc('month', p_round_month)::date;
  v_p1from date := (date_trunc('month', p_round_month) - interval '1 month')::date + 25;
  v_p1to   date := date_trunc('month', p_round_month)::date + 9;
  v_p2from date := date_trunc('month', p_round_month)::date + 10;
  v_p2to   date := date_trunc('month', p_round_month)::date + 24;
  v_emp    staff.employees;
  v_prof   staff.payroll_profiles;
  v_rest   smallint[];
  v_s1     text; v_r1 jsonb;
  v_s2     text; v_r2 jsonb;
  v_prev   staff.diligence_results;
  v_open   staff.diligence_openings;
  v_rule   staff.diligence_rules;
  v_result text;
  v_before integer;
  v_after  integer;
  v_amount numeric;
  v_reasons jsonb := '[]';
  v_old    staff.diligence_results;
  v_new    staff.diligence_results;
  v_locked boolean;
begin
  perform staff.require_payroll();
  select * into v_emp from staff.employees where id = p_employee_id;
  if not found then raise exception 'employee not found'; end if;
  select * into v_prof from staff.payroll_profiles where employee_id = p_employee_id;
  if v_prof.pay_group = 'security_guard' then
    raise exception 'รปภ. ยังไม่คำนวณเบี้ยขยันอัตโนมัติ (รอยืนยันสิทธิ)';
  end if;
  v_rest := coalesce(v_prof.rest_weekdays,
    array[(select weekly_rest_dow from staff.settings limit 1)]::smallint[]);

  select status, reasons into v_s1, v_r1 from staff.diligence_period_status(p_employee_id, v_p1from, v_p1to, v_rest);
  select status, reasons into v_s2, v_r2 from staff.diligence_period_status(p_employee_id, v_p2from, v_p2to, v_rest);
  v_reasons := jsonb_build_array(
    jsonb_build_object('period', 1, 'from', v_p1from, 'to', v_p1to, 'status', v_s1) || v_r1,
    jsonb_build_object('period', 2, 'from', v_p2from, 'to', v_p2to, 'status', v_s2) || v_r2);

  select * into v_rule from staff.diligence_rules where effective_from <= v_round order by effective_from desc limit 1;

  if v_prof.diligence_mode is distinct from 'eligible' then
    v_result := 'needs_decision';
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'eligibility_unconfirmed'));
  elsif v_emp.hired_on > v_p1from or v_emp.left_on < v_p2to then
    -- Mid-round start or leave: the user decides; the system does not.
    v_result := 'needs_decision';
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'partial_round',
      'hired_on', v_emp.hired_on, 'left_on', v_emp.left_on));
  elsif v_s1 = 'absent' or v_s2 = 'absent' then
    v_result := 'fail';
  elsif v_s1 = 'pending' or v_s2 = 'pending' then
    v_result := 'pending';
  else
    v_result := 'pass';
  end if;

  -- Streak before this round: previous round's result, or the opening balance entered for that round.
  select * into v_prev from staff.diligence_results
  where employee_id = p_employee_id and round_month = (v_round - interval '1 month')::date and status = 'current';
  select * into v_open from staff.diligence_openings where employee_id = p_employee_id;
  if v_prev.id is not null then
    if v_prev.result = 'pass' then v_before := v_prev.streak_after;
    elsif v_prev.result = 'fail' then v_before := 0;
    else v_before := null; end if;
  elsif v_open.id is not null and v_open.as_of_round = (v_round - interval '1 month')::date then
    v_before := v_open.streak;
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'opening_streak', 'streak', v_open.streak,
      'as_of_round', v_open.as_of_round));
  elsif not exists (select 1 from staff.diligence_results where employee_id = p_employee_id and round_month < v_round)
        and v_open.id is null then
    v_before := null;   -- first round in the system with no opening entered: ask, don't guess 0
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'opening_missing'));
  else
    v_before := null;
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'previous_round_missing'));
  end if;

  if v_result = 'fail' then
    v_after := 0; v_amount := 0;
  elsif v_result = 'pass' and v_before is null then
    v_result := 'pending'; v_after := null; v_amount := null;
    v_reasons := v_reasons || jsonb_build_array(jsonb_build_object('code', 'streak_unknown'));
  elsif v_result = 'pass' then
    if v_rule.id is null then raise exception 'ยังไม่มีอัตราเบี้ยขยันที่มีผลสำหรับรอบ %', v_round; end if;
    v_after := v_before + 1;
    v_amount := case v_after when 1 then v_rule.tier1 when 2 then v_rule.tier2 else v_rule.tier3 end;
  else
    v_after := null; v_amount := null;   -- pending: nothing cut, streak not reset
  end if;

  select * into v_old from staff.diligence_results
  where employee_id = p_employee_id and round_month = v_round and status = 'current' for update;
  if v_old.id is not null and (v_old.period1_status, v_old.period2_status, v_old.result, v_old.streak_before,
      v_old.streak_after, v_old.amount, v_old.reasons)
      is not distinct from (v_s1, v_s2, v_result, v_before, v_after, v_amount, v_reasons) then
    return v_old;   -- nothing changed
  end if;

  -- Already on a closed or paid period? Keep that period as it is and flag for review.
  v_locked := exists (select 1 from staff.payroll_lines l join staff.pay_periods pp on pp.id = l.period_id
                      where l.register_id = v_old.id and pp.payroll_status in ('closed', 'paid'));
  if v_old.id is not null then
    update staff.diligence_results set status = 'superseded' where id = v_old.id;
  end if;
  insert into staff.diligence_results (employee_id, round_month, period1_status, period2_status, result,
    streak_before, streak_after, amount, rule_id, reasons, needs_review, note)
  values (p_employee_id, v_round, v_s1, v_s2, v_result, v_before, v_after, v_amount,
    case when v_result = 'pass' then v_rule.id end, v_reasons, coalesce(v_locked, false),
    coalesce(nullif(trim(p_note), ''),
      case when v_locked then 'ผลเปลี่ยนหลังปิดงวดที่จ่ายรอบนี้แล้ว ต้องตรวจและปรับในงวดเปิด' end))
  returning * into v_new;

  -- A changed streak changes the next round's tier: flag the next round if it was already evaluated.
  if v_old.id is not null and v_old.streak_after is distinct from v_new.streak_after then
    update staff.diligence_results set needs_review = true,
      note = coalesce(note || ' · ', '') || 'รอบก่อนหน้าถูกแก้ ต้องประเมินใหม่'
    where employee_id = p_employee_id and round_month = (v_round + interval '1 month')::date and status = 'current';
  end if;
  return v_new;
end
$$;

-- Clears the review flag after the user has looked at a changed result (with a note).
create function staff.ack_diligence_review(p_result_id uuid, p_note text) returns staff.diligence_results
language plpgsql security definer set search_path = '' as $$
declare v staff.diligence_results;
begin
  perform staff.require_payroll();
  if length(trim(coalesce(p_note, ''))) < 5 then raise exception 'ต้องระบุผลการตรวจอย่างน้อย 5 ตัวอักษร'; end if;
  update staff.diligence_results set needs_review = false, note = coalesce(note || ' · ', '') || trim(p_note)
  where id = p_result_id and status = 'current' returning * into v;
  if not found then raise exception 'result not found'; end if;
  return v;
end
$$;

-- ---------------------------------------------------------------------------
-- 15. Old-file / opening-balance import (preview with p_dry_run, then confirm)
-- Approved history is stored exactly as given and never recalculated, never re-paid, never re-deducted.
-- Rows already in the system (same key) are skipped and listed; the same file can't be imported twice.
-- ---------------------------------------------------------------------------
create function staff.legacy_num(p jsonb, k text) returns numeric
language plpgsql immutable set search_path = '' as $$
begin
  return staff.payslip_number(p, k);
exception when others then
  return 'NaN'::numeric;
end
$$;

create function staff.legacy_date(p jsonb, k text) returns date
language plpgsql immutable set search_path = '' as $$
declare v text := nullif(trim(coalesce(p ->> k, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^\d{4}-\d{2}-\d{2}$' then return 'infinity'::date; end if;
  return v::date;
exception when others then
  return 'infinity'::date;
end
$$;

create function staff.import_legacy(p_kind text, p_rows jsonb, p_file_name text, p_file_sha256 text,
                                    p_dry_run boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_errors   jsonb := '[]';
  v_warn     jsonb := '[]';
  v_r        jsonb;
  v_n        integer := 0;
  v_new      integer := 0;
  v_dup      integer := 0;
  v_rowno    text;
  v_emp      uuid;
  v_import   uuid;
  v_totals   jsonb := '{}';
  v_keys     text[] := '{}';
  v_key      text;
  n_gross numeric; n_sso numeric; n_tax numeric; n_fund numeric; n_other numeric; n_net numeric; n_base numeric;
  d_start date; d_end date; d_pay date; d_sso date;
  t_gross numeric := 0; t_sso numeric := 0; t_tax numeric := 0; t_net numeric := 0;
  v_bad   text;
begin
  if p_kind = 'employees' then
    if not staff.is_hr() then raise exception 'only HR may import employees' using errcode = '42501'; end if;
  else
    perform staff.require_payroll();
  end if;
  if p_kind not in ('employees', 'rates', 'payroll_history', 'ytd_openings', 'diligence_openings') then
    raise exception 'unknown import kind %', p_kind;
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'ไม่มีแถวข้อมูล'; end if;
  if coalesce(p_file_sha256, '') !~ '^[0-9a-f]{64}$' then raise exception 'invalid file hash'; end if;
  if exists (select 1 from staff.legacy_imports where kind = p_kind and file_sha256 = p_file_sha256) then
    return jsonb_build_object('ok', false, 'errors', jsonb_build_array(jsonb_build_object('row', null,
      'message', 'ไฟล์นี้นำเข้าไปแล้ว (ไฟล์เดียวกันทุกไบต์)')), 'warnings', '[]'::jsonb, 'summary', '{}'::jsonb);
  end if;
  if not p_dry_run then
    insert into staff.legacy_imports (kind, file_name, file_sha256, row_count)
    values (p_kind, coalesce(nullif(trim(p_file_name), ''), 'import'), p_file_sha256, jsonb_array_length(p_rows))
    returning id into v_import;
  end if;

  for v_r in select * from jsonb_array_elements(p_rows) loop
    v_n := v_n + 1;
    v_rowno := coalesce(v_r ->> 'row', v_n::text);
    v_emp := null;
    if p_kind <> 'employees' then
      select id into v_emp from staff.employees where employee_code = upper(trim(v_r ->> 'employee_code'));
      if v_emp is null then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ไม่พบรหัสพนักงาน ' || coalesce(v_r ->> 'employee_code', ''));
        continue;
      end if;
    end if;

    if p_kind = 'employees' then
      v_key := upper(trim(coalesce(v_r ->> 'employee_code', '')));
      if v_key = '' or nullif(trim(v_r ->> 'full_name'), '') is null then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ต้องมีรหัสและชื่อ'); continue;
      end if;
      if staff.legacy_date(v_r, 'hired_on') = 'infinity' then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'วันเริ่มงานต้องเป็น YYYY-MM-DD'); continue;
      end if;
      if exists (select 1 from staff.employees where employee_code = v_key) then
        v_dup := v_dup + 1; v_warn := v_warn || jsonb_build_object('row', v_rowno, 'message', 'มีรหัส ' || v_key || ' แล้ว ข้าม (ไม่แก้ทะเบียนเดิม)');
        continue;
      end if;
      if not p_dry_run then
        insert into staff.employees (employee_code, full_name, department, hired_on)
        values (v_key, trim(v_r ->> 'full_name'), nullif(trim(v_r ->> 'department'), ''), staff.legacy_date(v_r, 'hired_on'));
      end if;

    elsif p_kind = 'rates' then
      d_start := staff.legacy_date(v_r, 'effective_from');
      v_key := v_emp::text || '|' || coalesce(d_start::text, '');
      if d_start is null or d_start = 'infinity' then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'วันมีผลต้องเป็น YYYY-MM-DD'); continue;
      end if;
      select string_agg(k, ', ') into v_bad from unnest(array['monthly_salary', 'daily_wage', 'allowance_per_day',
        'skill_per_day', 'dirty_amount', 'position_amount', 'safety_amount', 'extras_total_w']) k
      where staff.legacy_num(v_r, k) = 'NaN' or staff.legacy_num(v_r, k) < 0;
      if v_bad is not null then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ตัวเลขไม่ถูกต้อง: ' || v_bad); continue;
      end if;
      if staff.legacy_num(v_r, 'extras_total_w') is not null and staff.legacy_num(v_r, 'extras_total_w') <>
         coalesce(staff.legacy_num(v_r, 'allowance_per_day'), 0) + coalesce(staff.legacy_num(v_r, 'skill_per_day'), 0)
         + coalesce(staff.legacy_num(v_r, 'dirty_amount'), 0) + coalesce(staff.legacy_num(v_r, 'position_amount'), 0)
         + coalesce(staff.legacy_num(v_r, 'safety_amount'), 0) then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'คอลัมน์ W ไม่เท่ากับ R+S+T+U+V'); continue;
      end if;
      if exists (select 1 from staff.pay_rates where employee_id = v_emp and effective_from = d_start) then
        v_dup := v_dup + 1; v_warn := v_warn || jsonb_build_object('row', v_rowno, 'message', 'มีอัตราวันมีผลนี้แล้ว ข้าม');
        continue;
      end if;
      if not p_dry_run then
        insert into staff.pay_rates (employee_id, effective_from, monthly_salary, daily_wage, allowance_per_day,
          skill_per_day, dirty_amount, position_amount, safety_amount, extras_total_w, source)
        values (v_emp, d_start, staff.legacy_num(v_r, 'monthly_salary'), staff.legacy_num(v_r, 'daily_wage'),
          staff.legacy_num(v_r, 'allowance_per_day'), staff.legacy_num(v_r, 'skill_per_day'),
          staff.legacy_num(v_r, 'dirty_amount'), staff.legacy_num(v_r, 'position_amount'),
          staff.legacy_num(v_r, 'safety_amount'), staff.legacy_num(v_r, 'extras_total_w'),
          coalesce(nullif(trim(v_r ->> 'source'), ''), p_file_name || ' แถว ' || v_rowno));
      end if;

    elsif p_kind = 'payroll_history' then
      d_start := staff.legacy_date(v_r, 'start_date'); d_end := staff.legacy_date(v_r, 'end_date');
      d_pay := staff.legacy_date(v_r, 'pay_date'); d_sso := staff.legacy_date(v_r, 'sso_month');
      v_key := v_emp::text || '|' || coalesce(d_start::text, '') || '|' || coalesce(d_end::text, '');
      if d_start is null or d_end is null or d_pay is null or 'infinity' in (d_start, d_end, d_pay)
         or d_sso = 'infinity' or d_end < d_start then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'วันที่งวด/วันจ่าย/เดือน SSO ไม่ถูกต้อง'); continue;
      end if;
      n_gross := staff.legacy_num(v_r, 'gross_income'); n_sso := coalesce(staff.legacy_num(v_r, 'sso'), 0);
      n_tax := coalesce(staff.legacy_num(v_r, 'tax'), 0); n_fund := coalesce(staff.legacy_num(v_r, 'fund_employee'), 0);
      n_other := coalesce(staff.legacy_num(v_r, 'other_deductions'), 0); n_net := staff.legacy_num(v_r, 'net_pay');
      n_base := staff.legacy_num(v_r, 'sso_base');
      if 'NaN' in (n_gross, n_sso, n_tax, n_fund, n_other, n_net, coalesce(n_base, 0)) or n_gross is null or n_net is null then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ตัวเลขไม่ครบหรือไม่ถูกต้อง'); continue;
      end if;
      if n_net <> n_gross - n_sso - n_tax - n_fund - n_other then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message',
          format('รับสุทธิ %s ไม่เท่ารายได้ − รายการหัก (%s)', n_net, n_gross - n_sso - n_tax - n_fund - n_other));
        continue;
      end if;
      if exists (select 1 from staff.payroll_history where employee_id = v_emp and start_date = d_start and end_date = d_end) then
        v_dup := v_dup + 1; v_warn := v_warn || jsonb_build_object('row', v_rowno, 'message', 'มีประวัติงวดนี้แล้ว ข้าม'); continue;
      end if;
      if exists (select 1 from staff.payroll_payments pay join staff.pay_periods pp on pp.id = pay.period_id
                 where pay.employee_id = v_emp and pay.status = 'paid' and pp.start_date <= d_end and pp.end_date >= d_start) then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'งวดนี้จ่ายผ่านระบบแล้ว ห้ามนำเข้าซ้ำ (YTD ซ้ำ)'); continue;
      end if;
      t_gross := t_gross + n_gross; t_sso := t_sso + n_sso; t_tax := t_tax + n_tax; t_net := t_net + n_net;
      if not p_dry_run then
        insert into staff.payroll_history (employee_id, period_label, start_date, end_date, pay_date, sso_month,
          gross_income, sso_base, sso, tax, fund_employee, other_deductions, net_pay, items, import_id)
        values (v_emp, coalesce(nullif(trim(v_r ->> 'period_label'), ''), d_start || ' – ' || d_end), d_start, d_end, d_pay,
          date_trunc('month', d_sso)::date, n_gross, n_base, n_sso, n_tax, n_fund, n_other, n_net,
          coalesce(v_r -> 'items', '{}'), v_import);
      end if;

    elsif p_kind = 'ytd_openings' then
      d_end := staff.legacy_date(v_r, 'as_of');
      v_key := v_emp::text || '|' || coalesce(extract(year from d_end)::text, '');
      if d_end is null or d_end = 'infinity' then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'as_of ต้องเป็น YYYY-MM-DD'); continue;
      end if;
      n_gross := staff.legacy_num(v_r, 'income'); n_sso := coalesce(staff.legacy_num(v_r, 'sso'), 0);
      n_tax := coalesce(staff.legacy_num(v_r, 'tax'), 0); n_fund := coalesce(staff.legacy_num(v_r, 'fund_employee'), 0);
      if 'NaN' in (n_gross, n_sso, n_tax, n_fund) or n_gross is null or least(n_gross, n_sso, n_tax, n_fund) < 0 then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ตัวเลขไม่ถูกต้อง'); continue;
      end if;
      if exists (select 1 from staff.ytd_openings where employee_id = v_emp and tax_year = extract(year from d_end)) then
        v_dup := v_dup + 1; v_warn := v_warn || jsonb_build_object('row', v_rowno, 'message', 'มียอดยกมาปีนี้แล้ว ข้าม'); continue;
      end if;
      if exists (select 1 from staff.payroll_payments pay join staff.pay_periods pp on pp.id = pay.period_id
                 where pay.employee_id = v_emp and pay.status = 'paid' and pp.pay_date <= d_end
                   and extract(year from pp.pay_date) = extract(year from d_end)) then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'มีการจ่ายผ่านระบบก่อนวันที่ยกมา ยอดจะนับซ้ำ'); continue;
      end if;
      t_gross := t_gross + n_gross; t_sso := t_sso + n_sso; t_tax := t_tax + n_tax;
      if not p_dry_run then
        insert into staff.ytd_openings (employee_id, tax_year, as_of, income, sso, tax, fund_employee, import_id, note)
        values (v_emp, extract(year from d_end)::int, d_end, n_gross, n_sso, n_tax, n_fund, v_import, nullif(trim(v_r ->> 'note'), ''));
      end if;

    elsif p_kind = 'diligence_openings' then
      d_end := staff.legacy_date(v_r, 'as_of_round');
      v_key := v_emp::text;
      n_base := staff.legacy_num(v_r, 'streak');
      if d_end is null or d_end = 'infinity' or n_base is null or n_base = 'NaN' or n_base < 0 or n_base <> trunc(n_base) then
        v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ต้องมีจำนวนรอบติดต่อกัน (จำนวนเต็ม) และรอบอ้างอิง YYYY-MM-01'); continue;
      end if;
      if exists (select 1 from staff.diligence_openings where employee_id = v_emp) then
        v_dup := v_dup + 1; v_warn := v_warn || jsonb_build_object('row', v_rowno, 'message', 'มียอดยกมาเบี้ยขยันแล้ว ข้าม (แก้ที่หน้าตั้งค่า)'); continue;
      end if;
      if not p_dry_run then
        insert into staff.diligence_openings (employee_id, streak, as_of_round, note)
        values (v_emp, n_base::int, date_trunc('month', d_end)::date,
          coalesce(nullif(trim(v_r ->> 'note'), ''), 'นำเข้าจาก ' || p_file_name));
      end if;
    end if;

    if v_key = any (v_keys) then
      v_errors := v_errors || jsonb_build_object('row', v_rowno, 'message', 'ซ้ำกับแถวก่อนหน้าในไฟล์เดียวกัน');
      continue;
    end if;
    v_keys := v_keys || v_key;
    v_new := v_new + 1;
  end loop;

  v_totals := jsonb_build_object('gross_income', t_gross, 'sso', t_sso, 'tax', t_tax, 'net_pay', t_net);
  if jsonb_array_length(v_errors) > 0 and not p_dry_run then
    raise exception 'นำเข้าไม่ได้ มีข้อผิดพลาด % แถว (ดูตัวอย่างก่อนยืนยัน)', jsonb_array_length(v_errors);
  end if;
  if not p_dry_run then
    update staff.legacy_imports set row_count = v_new, totals = v_totals where id = v_import;
  end if;
  return jsonb_build_object('ok', jsonb_array_length(v_errors) = 0, 'errors', v_errors, 'warnings', v_warn,
    'summary', jsonb_build_object('rows', v_n, 'new', v_new, 'duplicates', v_dup, 'totals', v_totals,
      'import_id', v_import));
end
$$;

grant select on staff.loan_status, staff.payroll_ytd to authenticated;

-- ---------------------------------------------------------------------------
-- 16. Execute rights
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'require_payroll()', 'log_payroll(uuid, uuid, text, text, jsonb)', 'register_pending(uuid, uuid)',
    'check_register_line(text, uuid, uuid, staff.pay_periods, numeric)',
    'diligence_period_status(uuid, date, date, smallint[])', 'legacy_num(jsonb, text)', 'legacy_date(jsonb, text)'] loop
    execute format('revoke all on function staff.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array[
    'set_formula_status(text, text, text, date)', 'formula_enabled(text)', 'debt_balance(text, uuid)', 'payroll_people()',
    'save_payroll_employee(uuid, uuid, jsonb, jsonb)', 'set_company_report_month(uuid, date, boolean)', 'set_statutory_sso_month(uuid, date, text)',
    'payroll_period_issues(uuid)',
    'payroll_sso_context(uuid)', 'set_payroll_status(uuid, text, text)', 'close_payroll_period(uuid, text)',
    'confirm_payroll_payment(uuid, uuid, numeric, text, text, date, text)', 'reverse_payroll_payment(uuid, text)',
    'record_debt_entry(text, uuid, text, numeric, text)', 'evaluate_diligence(uuid, date, text)',
    'ack_diligence_review(uuid, text)', 'import_legacy(text, jsonb, text, text, boolean)'] loop
    execute format('revoke all on function staff.%s from public, anon', f);
    execute format('grant execute on function staff.%s to authenticated', f);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 17. Monthly reports: SSO month (period 1 / period 2 / month) and welfare fund (period / month / year + remittance)
-- ---------------------------------------------------------------------------
-- SSO by the company's SSO month. Only closed/paid periods count as final; open ones are shown with their status.
create view staff.sso_period_report with (security_invoker = true) as
select pp.company_report_month, pp.company_report_due, pp.statutory_sso_month, pp.statutory_remit_due, pp.statutory_sso_note,
  l.employee_id, pp.id as period_id, pp.name as period_name,
  pp.start_date, pp.end_date, pp.pay_date, pp.payroll_status,
  case when extract(day from pp.end_date) = 10 then 1 when extract(day from pp.end_date) = 25 then 2 end as period_no,
  sum(case when i.in_sso_base = 'yes' then l.amount else 0 end) as sso_base,
  sum(case when l.item_code = 'SSO' then l.amount else 0 end) as sso
from staff.payroll_lines l
join staff.pay_periods pp on pp.id = l.period_id
join staff.pay_items i on i.code = l.item_code
where pp.company_report_month is not null
group by pp.company_report_month, pp.company_report_due, pp.statutory_sso_month, pp.statutory_remit_due, pp.statutory_sso_note,
  l.employee_id, pp.id, pp.name, pp.start_date, pp.end_date, pp.pay_date, pp.payroll_status;

-- Confirming the SSO filing report of a company month: blocked until every period in it is closed and has an
-- accountant-confirmed statutory month (a warning alone is not enough).
create table staff.sso_filings (
  id                   uuid primary key default gen_random_uuid(),
  company_report_month date not null unique,
  statutory_months     date[] not null,
  note                 text not null check (length(trim(note)) >= 5),
  confirmed_by         uuid references staff.employees (id) default staff.current_employee_id(),
  confirmed_at         timestamptz not null default now()
);
create trigger append_only before update or delete on staff.sso_filings for each row execute function staff.block_change();
alter table staff.sso_filings enable row level security;
create policy payroll_read on staff.sso_filings for select to authenticated using (staff.is_payroll());
grant select on staff.sso_filings to authenticated;
grant all on staff.sso_filings to service_role;

create function staff.confirm_sso_filing(p_month date, p_note text) returns staff.sso_filings
language plpgsql security definer set search_path = '' as $$
declare
  v_bad text;
  v     staff.sso_filings;
begin
  perform staff.require_payroll();
  if length(trim(coalesce(p_note, ''))) < 5 then raise exception 'ต้องระบุหมายเหตุการยืนยัน'; end if;
  if not exists (select 1 from staff.pay_periods where company_report_month = p_month) then
    raise exception 'ไม่มีงวดในเดือนรายงานนี้';
  end if;
  select string_agg(name, ', ' order by start_date) into v_bad from staff.pay_periods
  where company_report_month = p_month and statutory_sso_month is null;
  if v_bad is not null then
    raise exception 'บัญชียังไม่ยืนยันเดือนนำส่งตามกฎหมายของงวด: %', v_bad using errcode = '42501';
  end if;
  select string_agg(name, ', ' order by start_date) into v_bad from staff.pay_periods
  where company_report_month = p_month and payroll_status not in ('closed', 'paid');
  if v_bad is not null then raise exception 'ยังมีงวดที่ยังไม่ปิด: %', v_bad; end if;
  insert into staff.sso_filings (company_report_month, statutory_months, note)
  select p_month, array_agg(distinct statutory_sso_month order by statutory_sso_month), trim(p_note)
  from staff.pay_periods where company_report_month = p_month
  returning * into v;
  return v;
end
$$;

revoke all on function staff.confirm_sso_filing(date, text) from public, anon;
grant execute on function staff.confirm_sso_filing(date, text) to authenticated, service_role;

-- Welfare fund by DEDUCTION month (= month of the pay date: contributions are deducted when wages are paid).
-- Deliberately NOT tied to the SSO month mapping.
create view staff.fund_period_report with (security_invoker = true) as
select date_trunc('month', coalesce(pp.pay_date, pp.end_date))::date as deduction_month,
  (date_trunc('month', coalesce(pp.pay_date, pp.end_date)) + interval '1 month 14 days')::date as remit_due,
  l.employee_id, pp.id as period_id, pp.name as period_name, pp.pay_date, pp.payroll_status,
  sum(case when i.in_fund_base = 'yes' then l.amount else 0 end) as fund_base,
  sum(case when l.item_code = 'FUND_EMPLOYEE' then l.amount else 0 end) as fund_employee,
  sum(case when l.item_code = 'FUND_EMPLOYER' then l.amount else 0 end) as fund_employer
from staff.payroll_lines l
join staff.pay_periods pp on pp.id = l.period_id
join staff.pay_items i on i.code = l.item_code
group by 1, 2, l.employee_id, pp.id, pp.name, pp.pay_date, pp.payroll_status;

create table staff.fund_remittances (
  id               uuid primary key default gen_random_uuid(),
  deduction_month  date not null unique check (deduction_month = date_trunc('month', deduction_month)::date),
  due_date         date generated always as ((deduction_month + interval '1 month 14 days')::date) stored,
  employee_total   numeric(12, 2) not null check (employee_total >= 0),
  employer_total   numeric(12, 2) not null check (employer_total >= 0),
  remitted_on      date,
  reference        text,
  note             text,
  created_by       uuid references staff.employees (id) default staff.current_employee_id(),
  created_at       timestamptz not null default now(),
  check ((remitted_on is null) = (reference is null))
);
create trigger audit after insert or update on staff.fund_remittances for each row execute function staff.write_audit();
create trigger no_delete before delete on staff.fund_remittances for each row execute function staff.block_change();
alter table staff.fund_remittances enable row level security;
create policy payroll_read on staff.fund_remittances for select to authenticated using (staff.is_payroll());
create policy payroll_insert on staff.fund_remittances for insert to authenticated with check (staff.is_payroll());
create policy payroll_update on staff.fund_remittances for update to authenticated using (staff.is_payroll()) with check (staff.is_payroll());
grant select, insert (deduction_month, employee_total, employer_total, remitted_on, reference, note),
  update (remitted_on, reference, note) on staff.fund_remittances to authenticated;
grant all on staff.fund_remittances to service_role;
grant select on staff.sso_period_report, staff.fund_period_report to authenticated;
