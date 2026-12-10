# ติดตั้ง QSPD Staff (เฟส 1: ลงเวลา) — ทำครั้งเดียว

ใช้เวลาประมาณ 30 นาที ไม่มีค่าใช้จ่ายในแพ็กเกจฟรี ไม่ต้องมี Google Workspace

## 1. สร้าง Supabase โปรเจกต์ใหม่ (แยกจากระบบอะไหล่)
1. https://supabase.com/dashboard → New project → ตั้งชื่อ `qspd-staff` → Region: **Southeast Asia (Singapore)** → ตั้งรหัสผ่านฐานข้อมูลแล้วเก็บไว้ (ไม่ต้องใส่ในระบบ)
2. รอสร้างเสร็จ แล้วเปิด **SQL Editor** → New query → คัดลอกเนื้อหาไฟล์ในโฟลเดอร์ `supabase/migrations/` ทีละไฟล์ **ตามลำดับชื่อไฟล์** วาง แล้วกด Run ต้องขึ้น Success ทุกไฟล์
   - `20261210000100_staff_attendance.sql`
   - `20261210000200_settings_late_selfie_retention.sql`
   - `20261210000300_selfie_purge_cron.sql` (เปิด pg_cron/pg_net และตั้งงานลบเซลฟีวันละครั้ง 02:00 น.)
   - `20261210000400_payslips.sql` (สลิปเงินเดือน, bucket ส่วนตัว `staff-payroll` ซึ่งไม่ถูกลบอัตโนมัติ)
   - `20261210000500_payslip_drafts_versions.sql` (แก้ไขจากการรีวิว: ฉบับร่างแยกจากฉบับเผยแพร่, PDF ผูกเวอร์ชัน, ห้ามเขียนทับไฟล์, รายชื่อพนักงานสำหรับ Payroll) ต้องรัน **หลัง** 0400 เสมอ ถ้าเคยรัน 0400 ไปแล้ว ไม่ต้องรัน 0400 ซ้ำ รันเฉพาะ 0500 ข้อมูลเดิมถูกย้ายให้อัตโนมัติ
3. เปิด schema `staff` ให้แอปเรียกใช้: **Project Settings → Data API → Exposed schemas** เพิ่ม `staff` แล้ว Save
4. ปิดการสมัครเอง: **Authentication → Sign In / Providers → ปิด “Allow new users to sign up”** (พนักงานทุกคน HR เป็นคนสร้างบัญชีให้)
5. คัดลอก 2 ค่าไว้ใช้ในข้อ 3: **Project Settings → API**: Project URL และ anon key (หรือ publishable key)
   **ห้ามใช้ service_role / secret key ในแอปเด็ดขาด**

## 1.6 ตั้งค่าลบเซลฟีอัตโนมัติ (เกิน 20 วัน, วันละครั้ง)
ทำในโปรเจกต์ QSPD Staff ใหม่เท่านั้น ไม่ต้องใช้ Render Cron Job
1. สร้างรหัสลับ: **SQL Editor** รัน `select encode(extensions.gen_random_bytes(32), 'hex');` แล้วคัดลอกผลลัพธ์ (64 ตัวอักษร) เก็บไว้ชั่วคราว **อย่าใส่ใน repo หรือส่งในแชต**
2. **Edge Functions → Secrets** เพิ่ม `PURGE_CRON_SECRET` = รหัสลับจากข้อ 1
3. **Edge Functions → Deploy a new function → Via Editor** ตั้งชื่อ `purge-selfies` วางเนื้อหาไฟล์ `supabase/functions/purge-selfies/index.ts` ทั้งไฟล์ → Deploy
   แล้วเข้าไปที่ฟังก์ชัน → **Details/Settings → ปิด “Enforce JWT verification”** (ฟังก์ชันตรวจรหัสลับเอง)
4. **SQL Editor** รัน (ใส่ Project URL ของคุณ และรหัสลับเดียวกับข้อ 1):
   ```sql
   select vault.create_secret('https://YOUR-PROJECT-REF.supabase.co', 'qspd_staff_project_url');
   select vault.create_secret('รหัสลับจากข้อ 1', 'qspd_staff_purge_secret');
   ```
5. ทดสอบทันที: รัน `select staff.invoke_selfie_purge();` รอ 5 วินาที แล้วรัน
   `select status_code, content from net._http_response order by created desc limit 1;` ต้องได้ `200` และ `"ok":true`
   ในแอป เมนู **ตั้งค่า** จะแสดง “ลบอัตโนมัติครั้งล่าสุด … สำเร็จ”
6. ตรวจงานตั้งเวลา: **Integrations → Cron** ต้องมีงาน `qspd-staff-purge-selfies` เวลา `0 19 * * *` (= 02:00 น. เวลาไทย)

ทางเลือกสำหรับคนใช้ Supabase CLI แทนข้อ 2–3: `npx supabase login` → `npx supabase link --project-ref YOUR-PROJECT-REF` → `npx supabase secrets set PURGE_CRON_SECRET=...` → `npx supabase functions deploy purge-selfies --no-verify-jwt`

ระบบลบ **ไฟล์รูปจริงผ่าน Storage API** ไม่ใช่แค่แถวข้อมูล ประวัติลงเวลาเก็บไว้ครบและแสดง “รูปหมดอายุการจัดเก็บ” ทุกครั้งที่ลบ (รวมครั้งที่ล้มเหลว) ถูกบันทึกให้ดูในเมนูตั้งค่า ถ้าระบบลบอัตโนมัติไม่ทำงานเกิน 2 วัน หน้าตั้งค่าจะเตือนเป็นสีแดง

## 2. สร้างผู้ดูแลระบบคนแรก (คุณเอง)
1. **Authentication → Users → Add user → Create new user**: ใส่อีเมลของคุณ ตั้งรหัสผ่าน ติ๊ก **Auto Confirm User**
2. **SQL Editor** รัน (แก้ชื่อและอีเมลให้ตรง ใช้อีเมลตัวพิมพ์เล็ก):
   ```sql
   insert into staff.employees (employee_code, full_name, email, role)
   values ('ADMIN01', 'ชื่อ นามสกุล', 'you@example.com', 'admin');
   ```
3. ล็อกอินครั้งแรกระบบจะผูกบัญชีให้อัตโนมัติ

## 3. ขึ้นเว็บบน Render (Static Site ฟรี ไม่หลับ)
1. https://dashboard.render.com → New → **Blueprint** → เลือก repo `QSPDEn/qspd-staff` สาขา `main`
2. Render อ่าน `render.yaml` แล้วถาม `VITE_SUPABASE_URL` และ `VITE_SUPABASE_ANON_KEY` → วางค่าจากข้อ 1.5
3. รอ build เสร็จ จะได้ลิงก์ `https://qspd-staff.onrender.com` (หรือชื่อใกล้เคียง)
4. กลับไป Supabase → **Authentication → URL Configuration → Site URL** ใส่ลิงก์ Render นั้น

## 4. เริ่มใช้งาน
- สลิปเงินเดือน: ดูวิธีใช้ที่ [payslips-th.md](payslips-th.md) ผู้ดูแลระบบเห็นเมนู **เงินเดือน** อัตโนมัติ คนอื่นต้องได้รับสิทธิ์ Payroll จากผู้ดูแลระบบในหน้าพนักงาน
0. เมนู **ตั้งค่า**: ตรวจเวลาเข้างาน (ค่าเริ่มต้น 08:30:00: ลงเวลา 08:30:00 ตรงเวลา, ตั้งแต่ 08:30:01 สาย) จำนวนวันเก็บเซลฟีตั้งไว้ 20 วัน (แก้ได้) เขตเวลาใช้ Asia/Bangkok เสมอ
1. ล็อกอินด้วยบัญชีผู้ดูแลระบบ → เมนู **สถานที่** → เพิ่มสถานที่ ไปยืนที่บริษัทแล้วกด “ใช้ตำแหน่งปัจจุบันของฉัน” (หรือคัดลอกพิกัดจาก Google Maps) รัศมีเริ่มต้น 150 ม.
2. เมนู **พนักงาน** → เพิ่มพนักงาน (ถ้าไม่มีอีเมล ระบบใช้ `รหัสพนักงาน@staff.qspd.local`)
3. สร้างบัญชีล็อกอินให้พนักงานใน Supabase แบบข้อ 2.1 ด้วยอีเมลเดียวกัน แล้วแจ้งรหัสผ่านชั่วคราว
4. พนักงานเปิดลิงก์ใน **Chrome (Android) หรือ Safari (iPhone)** → ล็อกอินด้วยรหัสพนักงาน → อนุญาต Location และ Camera → “เพิ่มลงหน้าจอหลัก” เพื่อใช้เหมือนแอป
   ถ้าเปิดจากลิงก์ใน LINE ให้กด “เปิดในเบราว์เซอร์” ก่อน เพราะเบราว์เซอร์ใน LINE อาจเปิดกล้องไม่ได้

## ข้อจำกัดแบบฟรี
- Supabase ฟรี: พักโปรเจกต์ถ้าไม่มีการใช้งาน 7 วัน (ข้อมูลไม่หาย กด Restore), ฐานข้อมูล 500 MB, ไฟล์ 1 GB, ไม่มีสำรองข้อมูลอัตโนมัติ
  เซลฟีถูกบีบในมือถือให้ไม่เกิน 120 KB ต่อรูป (bucket ปฏิเสธไฟล์ที่ใหญ่กว่านี้) เก็บ 20 วัน: พนักงาน 50 คน × 2 รูป/วัน × 20 วัน ≤ ประมาณ 240 MB ซึ่งอยู่ในโควตาไฟล์ 1 GB
- Render Static Site ฟรี: ไม่หลับ แต่มีโควตาแบนด์วิดท์รายเดือน (เกินพอสำหรับ 50 คน)

## สำหรับนักพัฒนา
```
npx supabase start          # Supabase จำลองในเครื่อง (ต้องมี Docker) ใช้ migration และ Edge Function ในโฟลเดอร์ supabase/
cd app && cp .env.example .env.local   # ใส่ API_URL และ ANON_KEY จาก `npx supabase status`
npm ci && npm run dev
npm test                    # unit tests
SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_KEY=... npm run test:integration   # ทดสอบ RLS/storage จริง
```
