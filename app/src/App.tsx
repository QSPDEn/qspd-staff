import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { AuthProvider, canSeeTeam, isHr, isPayroll, useAuth } from './auth/AuthContext'
import { configMissing, supabase } from './lib/supabase'
import { AttendancePage } from './pages/admin/AttendancePage'
import { EmployeesPage } from './pages/admin/EmployeesPage'
import { PayrollPage } from './pages/admin/PayrollPage'
import { PayrollWorkPage } from './pages/admin/payroll/PayrollWorkPage'
import { SettingsPage } from './pages/admin/SettingsPage'
import { SitesPage } from './pages/admin/SitesPage'
import { ClockPage } from './pages/ClockPage'
import { HistoryPage } from './pages/HistoryPage'
import { LoginPage } from './pages/LoginPage'
import { PayslipsPage } from './pages/PayslipsPage'
import { ProfilePage } from './pages/ProfilePage'

// Face kiosk prototype: loaded only when used, so the normal app does not download the face engine.
const KioskApp = lazy(() => import('./pages/kiosk/KioskApp').then((m) => ({ default: m.KioskApp })))
const FacesPage = lazy(() => import('./pages/admin/FacesPage').then((m) => ({ default: m.FacesPage })))
const FaceBenchPage = lazy(() => import('./pages/FaceBenchPage').then((m) => ({ default: m.FaceBenchPage })))
const lazyFallback = <main className="login"><p className="muted">กำลังโหลด…</p></main>

/** A login without an employee row may be a registered kiosk device. */
function useKiosk(sessionUserId: string | undefined, hasEmployee: boolean) {
  const [isKiosk, setIsKiosk] = useState<boolean | null>(null)
  useEffect(() => {
    if (!sessionUserId || hasEmployee) { setIsKiosk(false); return }
    setIsKiosk(null)
    supabase.rpc('kiosk_whoami').then(({ data }) => setIsKiosk(!!data?.is_kiosk))
  }, [sessionUserId, hasEmployee])
  return isKiosk
}

function Shell() {
  const { loading, session, employee, error, signOut } = useAuth()
  const location = useLocation()
  const isKiosk = useKiosk(session?.user.id, !!employee)

  if (location.pathname === '/face-bench') {
    return <Suspense fallback={lazyFallback}><FaceBenchPage /></Suspense>
  }

  if (configMissing) {
    return <main className="login"><p className="error">ยังไม่ได้ตั้งค่า VITE_SUPABASE_URL และ VITE_SUPABASE_ANON_KEY</p></main>
  }
  if (loading) return <main className="login"><p className="muted">กำลังโหลด…</p></main>
  if (!session) return <LoginPage />
  if (!employee && isKiosk === null) return <main className="login"><p className="muted">กำลังโหลด…</p></main>
  if (!employee && isKiosk) {
    return <Suspense fallback={lazyFallback}><KioskApp userId={session.user.id} onSignOut={signOut} /></Suspense>
  }
  if (!employee) {
    return (
      <main className="login">
        <div className="card">
          <p>บัญชีนี้ยังไม่มีสิทธิ์ใช้งาน QSPD Staff หรือพ้นสภาพพนักงานแล้ว</p>
          <p className="muted small">แจ้ง HR ให้เพิ่มอีเมล {session.user.email} ในทะเบียนพนักงาน</p>
          {error && <p className="error small">{error}</p>}
          <button className="secondary" onClick={signOut}>ออกจากระบบ</button>
        </div>
      </main>
    )
  }

  return (
    <>
      <nav className="nav">
        <NavLink to="/" end>ลงเวลา</NavLink>
        <NavLink to="/history">ประวัติ</NavLink>
        <NavLink to="/payslips">สลิปเงินเดือน</NavLink>
        {canSeeTeam(employee) && <NavLink to="/admin/attendance">ทีม</NavLink>}
        {isHr(employee) && <NavLink to="/admin/employees">พนักงาน</NavLink>}
        {isHr(employee) && <NavLink to="/admin/sites">สถานที่</NavLink>}
        {isPayroll(employee) && <NavLink to="/admin/payroll-sheet">คิดเงินเดือน</NavLink>}
        {isPayroll(employee) && <NavLink to="/admin/payroll">สลิป</NavLink>}
        {isHr(employee) && <NavLink to="/admin/settings">ตั้งค่า</NavLink>}
        {isHr(employee) && <NavLink to="/admin/faces">ใบหน้า (ต้นแบบ)</NavLink>}
        <NavLink to="/me">ฉัน</NavLink>
      </nav>
      <Routes>
        <Route path="/" element={<ClockPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/me" element={<ProfilePage />} />
        <Route path="/payslips" element={<PayslipsPage />} />
        {isPayroll(employee) && <Route path="/admin/payroll" element={<PayrollPage />} />}
        {isPayroll(employee) && <Route path="/admin/payroll-sheet" element={<PayrollWorkPage />} />}
        {canSeeTeam(employee) && <Route path="/admin/attendance" element={<AttendancePage />} />}
        {isHr(employee) && <Route path="/admin/employees" element={<EmployeesPage />} />}
        {isHr(employee) && <Route path="/admin/sites" element={<SitesPage />} />}
        {isHr(employee) && <Route path="/admin/settings" element={<SettingsPage />} />}
        {isHr(employee) && <Route path="/admin/faces" element={<Suspense fallback={lazyFallback}><FacesPage /></Suspense>} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Shell />
      </AuthProvider>
    </BrowserRouter>
  )
}
