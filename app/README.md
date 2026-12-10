# QSPD Staff PWA

React + Vite + Supabase. ดูวิธีติดตั้งที่ [../docs/setup-th.md](../docs/setup-th.md)

- `src/lib/` ตรรกะที่ไม่ผูกกับหน้าจอ (ระยะทาง, เวลาไทย, อัปโหลดเซลฟี)
- `src/pages/` หน้าพนักงาน, `src/pages/admin/` หน้า HR/หัวหน้างาน
- `tests/unit` unit tests, `tests/integration` ทดสอบกับ Supabase จำลองจริง (RLS, storage, RPC)
- คีย์ที่ใส่ใน `VITE_*` ถูกส่งไปทุกเครื่อง ใช้ได้เฉพาะ anon/publishable key
