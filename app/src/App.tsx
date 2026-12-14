import { BrowserRouter, Navigate, NavLink, Route, Routes } from 'react-router-dom'
import { AuthProvider, canSeeTeam, isHr, isPayroll, useAuth } from './auth/AuthContext'
import { configMissing } from './lib/supabase'
import { AttendancePage } from './pages/admin/AttendancePage'
import { EmployeesPage } from './pages/admin/EmployeesPage'
import { PayrollPage } from './pages/admin/PayrollPage'
import { PayrollWorkPage } from './pages/admin/payroll/PayrollWorkPage'
import { ScanImportPage } from './pages/admin/ScanImportPage'
import { SettingsPage } from './pages/admin/SettingsPage'
import { SitesPage } from './pages/admin/SitesPage'
import { ClockPage } from './pages/ClockPage'
import { HistoryPage } from './pages/HistoryPage'
import { LoginPage } from './pages/LoginPage'
import { PayslipsPage } from './pages/PayslipsPage'
import { ProfilePage } from './pages/ProfilePage'

function Shell() {
  const { loading, session, employee, error, signOut } = useAuth()

  if (configMissing) {
    return <main className="login"><p className="error">ยังไม่ได้ตั้งค่า VITE_SUPABASE_URL และ VITE_SUPABASE_ANON_KEY</p></main>
  }
  if (loading) return <main className="login"><p className="muted">กำลังโหลด…</p></main>
  if (!session) return <LoginPage />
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
        {isHr(employee) && <NavLink to="/admin/scan-imports">สแกนนิ้ว</NavLink>}
        {isPayroll(employee) && <NavLink to="/admin/payroll-sheet">คิดเงินเดือน</NavLink>}
        {isPayroll(employee) && <NavLink to="/admin/payroll">สลิป</NavLink>}
        {isHr(employee) && <NavLink to="/admin/settings">ตั้งค่า</NavLink>}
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
        {isHr(employee) && <Route path="/admin/scan-imports" element={<ScanImportPage />} />}
        {isHr(employee) && <Route path="/admin/settings" element={<SettingsPage />} />}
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
