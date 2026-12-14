import { useState, type FormEvent } from 'react'
import { useAuth } from '../auth/AuthContext'
import { MyFaceConsent } from '../components/MyFaceConsent'
import { supabase } from '../lib/supabase'
import { errorText, ROLE_LABEL } from '../lib/text'

export function ProfilePage() {
  const { employee, signOut } = useAuth()
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  async function change(e: FormEvent) {
    e.preventDefault()
    if (pw.length < 8) return setMsg({ ok: false, text: 'รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร' })
    if (pw !== pw2) return setMsg({ ok: false, text: 'รหัสผ่านทั้งสองช่องไม่ตรงกัน' })
    const { error } = await supabase.auth.updateUser({ password: pw })
    setMsg(error ? { ok: false, text: errorText(error) } : { ok: true, text: 'เปลี่ยนรหัสผ่านแล้ว' })
    if (!error) { setPw(''); setPw2('') }
  }

  if (!employee) return null
  return (
    <main>
      <h1>ข้อมูลของฉัน</h1>
      <section className="card">
        <dl className="kv">
          <dt>ชื่อ</dt><dd>{employee.full_name}</dd>
          <dt>รหัสพนักงาน</dt><dd>{employee.employee_code}</dd>
          <dt>แผนก</dt><dd>{employee.department ?? '-'}</dd>
          <dt>สิทธิ์</dt><dd>{ROLE_LABEL[employee.role]}</dd>
        </dl>
      </section>
      <MyFaceConsent />
      <form className="card" onSubmit={change}>
        <h2>เปลี่ยนรหัสผ่าน</h2>
        <label>รหัสผ่านใหม่<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></label>
        <label>ยืนยันรหัสผ่านใหม่<input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" /></label>
        {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
        <button className="primary">บันทึก</button>
      </form>
      <button className="secondary" onClick={signOut}>ออกจากระบบ</button>
    </main>
  )
}
