import { useEffect, useState, type FormEvent } from 'react'
import { useAuth, type Employee } from '../../auth/AuthContext'
import type { Site } from '../../lib/geo'
import { codeEmail } from '../../lib/loginEmail'
import { LOGIN_DOMAIN, supabase } from '../../lib/supabase'
import { errorText, ROLE_LABEL, type Role } from '../../lib/text'

type Form = {
  id?: string
  employee_code: string
  full_name: string
  nickname: string
  email: string
  department: string
  role: Role
  work_site_id: string
  hired_on: string
  left_on: string
  active: boolean
  can_payroll: boolean
}
const empty: Form = { employee_code: '', full_name: '', nickname: '', email: '', department: '', role: 'employee', work_site_id: '', hired_on: '', left_on: '', active: true, can_payroll: false }

export function EmployeesPage() {
  const { employee: me } = useAuth()
  const [rows, setRows] = useState<Employee[]>([])
  const [sites, setSites] = useState<Site[]>([])
  const [form, setForm] = useState<Form | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const isAdmin = me?.role === 'admin'
  const roles: Role[] = isAdmin ? ['employee', 'supervisor', 'hr', 'admin'] : ['employee', 'supervisor']

  async function load() {
    const [e, s] = await Promise.all([
      supabase.from('employees').select('*').order('employee_code'),
      supabase.from('work_sites').select('*').order('name'),
    ])
    if (e.error || s.error) setError(errorText(e.error ?? s.error))
    setRows((e.data ?? []) as Employee[])
    setSites((s.data ?? []) as Site[])
  }
  useEffect(() => { load() }, [])

  const autoEmail = form ? codeEmail(form.employee_code, LOGIN_DOMAIN) : null

  async function save(ev: FormEvent) {
    ev.preventDefault()
    if (!form) return
    setError(null)
    const email = form.email.trim() || autoEmail
    if (!email) return setError('รหัสพนักงานมีอักขระที่ใช้เป็นชื่อล็อกอินไม่ได้ กรุณากรอกอีเมล หรือใช้รหัสที่เป็น A-Z 0-9 . _ - เท่านั้น')
    const row = {
      employee_code: form.employee_code.trim(),
      full_name: form.full_name.trim(),
      nickname: form.nickname.trim() || null,
      email,
      department: form.department.trim() || null,
      role: form.role,
      work_site_id: form.work_site_id || null,
      hired_on: form.hired_on || null,
      left_on: form.left_on || null,
      active: form.active,
      ...(isAdmin ? { can_payroll: form.can_payroll } : {}),
    }
    const res = form.id
      ? await supabase.from('employees').update(row).eq('id', form.id)
      : await supabase.from('employees').insert(row)
    if (res.error) return setError(errorText(res.error))
    setForm(null)
    load()
  }

  const shown = rows.filter((r) => !q || `${r.employee_code} ${r.full_name} ${r.nickname ?? ''} ${r.department ?? ''}`.toLowerCase().includes(q.toLowerCase()))
  const editable = (r: Employee) => isAdmin || (r.role !== 'hr' && r.role !== 'admin')

  return (
    <main className="wide">
      <h1>พนักงาน</h1>
      <details className="card">
        <summary>วิธีเปิดบัญชีล็อกอินให้พนักงาน</summary>
        <ol>
          <li>เพิ่มพนักงานที่หน้านี้ (ถ้าไม่มีอีเมล ระบบใช้ <code>รหัสพนักงาน@{LOGIN_DOMAIN}</code>)</li>
          <li>ใน Supabase Dashboard → Authentication → Users → Add user → Create new user ใส่อีเมลเดียวกัน ตั้งรหัสผ่านชั่วคราว และติ๊ก Auto Confirm User</li>
          <li>แจ้งพนักงานให้ล็อกอินด้วยรหัสพนักงาน (หรืออีเมล) แล้วเปลี่ยนรหัสผ่านที่เมนู “ฉัน”</li>
        </ol>
        <p className="muted small">ระบบผูกบัญชีให้อัตโนมัติเมื่อพนักงานล็อกอินครั้งแรก ถ้าพนักงานพ้นสภาพ ให้ปิด “ยังทำงานอยู่” แล้วลบหรือปิดผู้ใช้ใน Supabase ด้วย</p>
      </details>
      {error && <p className="error">{error}</p>}
      <div className="row toolbar">
        {!form && <button className="primary" onClick={() => { setError(null); setForm(empty) }}>+ เพิ่มพนักงาน</button>}
        <input placeholder="ค้นหา" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {form && (
        <form className="card" onSubmit={save}>
          <div className="row">
            <label>รหัสพนักงาน<input value={form.employee_code} onChange={(e) => setForm({ ...form, employee_code: e.target.value })} required /></label>
            <label>ชื่อ-นามสกุล<input value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} required /></label>
            <label>ชื่อเล่น<input value={form.nickname} onChange={(e) => setForm({ ...form, nickname: e.target.value })} /></label>
          </div>
          <label>อีเมลสำหรับล็อกอิน (เว้นว่างได้)
            <input type="email" value={form.email} placeholder={autoEmail ?? ''} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </label>
          <div className="row">
            <label>แผนก<input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} /></label>
            <label>สิทธิ์
              <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
                {roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
              </select>
            </label>
            <label>สถานที่ลงเวลา
              <select value={form.work_site_id} onChange={(e) => setForm({ ...form, work_site_id: e.target.value })}>
                <option value="">ทุกสถานที่ที่เปิดใช้</option>
                {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
          </div>
          <div className="row">
            <label>วันเริ่มงาน<input type="date" value={form.hired_on} onChange={(e) => setForm({ ...form, hired_on: e.target.value })} /></label>
            <label>วันพ้นสภาพ<input type="date" value={form.left_on} onChange={(e) => setForm({ ...form, left_on: e.target.value })} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> ยังทำงานอยู่ (ปิดแล้วจะล็อกอินใช้งานไม่ได้)</label>
          {isAdmin && <label className="check"><input type="checkbox" checked={form.can_payroll} onChange={(e) => setForm({ ...form, can_payroll: e.target.checked })} /> สิทธิ์ Payroll (เห็นและนำเข้าเงินเดือนของทุกคน)</label>}
          <div className="row">
            <button type="button" className="secondary" onClick={() => setForm(null)}>ยกเลิก</button>
            <button className="primary">บันทึก</button>
          </div>
        </form>
      )}
      <table>
        <thead><tr><th>รหัส</th><th>ชื่อ</th><th>แผนก</th><th>สิทธิ์</th><th>ล็อกอิน</th><th>สถานะ</th><th></th></tr></thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.id} className={r.active ? '' : 'muted'}>
              <td>{r.employee_code}</td>
              <td>{r.full_name}{r.nickname ? ` (${r.nickname})` : ''}</td>
              <td>{r.department ?? '-'}</td>
              <td>{ROLE_LABEL[r.role]}{r.can_payroll && <><br /><span className="small warn">Payroll</span></>}</td>
              <td>{r.email}<br /><span className="small">{r.user_id ? '✓ ผูกบัญชีแล้ว' : 'ยังไม่เคยล็อกอิน'}</span></td>
              <td>{r.active ? 'ทำงานอยู่' : 'พ้นสภาพ'}</td>
              <td>
                {editable(r) && (
                  <button className="link" onClick={() => setForm({
                    id: r.id, employee_code: r.employee_code, full_name: r.full_name, nickname: r.nickname ?? '', email: r.email ?? '',
                    department: r.department ?? '', role: r.role, work_site_id: r.work_site_id ?? '', hired_on: r.hired_on ?? '', left_on: r.left_on ?? '', active: r.active, can_payroll: r.can_payroll,
                  })}>แก้ไข</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  )
}
