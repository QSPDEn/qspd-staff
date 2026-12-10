import { useState, type FormEvent } from 'react'
import { loginEmail } from '../lib/loginEmail'
import { LOGIN_DOMAIN, supabase } from '../lib/supabase'
import { errorText } from '../lib/text'

export function LoginPage() {
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const { error } = await supabase.auth.signInWithPassword({ email: loginEmail(user, LOGIN_DOMAIN), password })
    if (error) setError(errorText(error))
    setBusy(false)
  }

  return (
    <main className="login">
      <h1>QSPD Staff</h1>
      <p className="muted">ลงเวลาทำงาน</p>
      <form onSubmit={submit} className="card">
        <label>
          รหัสพนักงาน หรืออีเมล
          <input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" autoCapitalize="none" required />
        </label>
        <label>
          รหัสผ่าน
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}</button>
        <p className="muted small">ลืมรหัสผ่าน ติดต่อ HR</p>
      </form>
    </main>
  )
}
