// Payroll for general staff: one page with tabs. Slips are still checked and published on the slip page (PR #6 flow).
import { useCallback, useEffect, useState } from 'react'
import { isHr, useAuth } from '../../../auth/AuthContext'
import { loadBase, PAYROLL_STATUS } from '../../../lib/payroll/api'
import { errorText } from '../../../lib/text'
import { DiligenceTab } from './DiligenceTab'
import { LegacyTab } from './LegacyTab'
import { RegistersTab } from './RegistersTab'
import { ReportsTab } from './ReportsTab'
import { SetupTab } from './SetupTab'
import { WorksheetTab } from './WorksheetTab'

export type Base = Awaited<ReturnType<typeof loadBase>> & { diligenceRule?: string }
type Tab = 'sheet' | 'reports' | 'diligence' | 'registers' | 'setup' | 'legacy'
const TABS: [Tab, string][] = [['sheet', 'แผ่นงานงวด'], ['reports', 'รายงานเดือน (ปกส./กองทุน)'], ['diligence', 'เบี้ยขยัน'], ['registers', 'ทะเบียนหนี้'], ['setup', 'ตั้งค่า'], ['legacy', 'นำเข้าข้อมูลเก่า']]

export function PayrollWorkPage() {
  const { employee } = useAuth()
  const [base, setBase] = useState<Base | null>(null)
  const [tab, setTab] = useState<Tab>('sheet')
  const [periodId, setPeriodId] = useState('')
  const [err, setErr] = useState<string | null>(null)

  const reloadBase = useCallback(async () => {
    try { setBase(await loadBase()) } catch (e) { setErr(errorText(e)) }
  }, [])
  useEffect(() => { void reloadBase() }, [reloadBase])

  const period = base?.periods.find((p) => p.id === periodId) ?? null
  return (
    <main className="wide">
      <h1>คิดเงินเดือน (พนักงานทั่วไป)</h1>
      <p className="muted small">กรอก/ดึงข้อมูล → คำนวณ → ตรวจ → ปิดงวด → สลิป → ยืนยันจ่าย · สูตรที่ยังรอยืนยันแสดงเป็นค่าแนะนำเท่านั้น · รปภ. ใช้ยอดที่ตรวจแล้ว (รอตรวจสูตรเฉพาะ รปภ.) · ไม่หักเงินจากการมาสายอัตโนมัติ</p>
      {err && <p className="error card">{err}</p>}
      <div className="tabs">{TABS.map(([k, l]) => <button key={k} className={'tab' + (tab === k ? ' active' : '')} onClick={() => setTab(k)}>{l}</button>)}</div>
      {!base ? <p className="muted">กำลังโหลด…</p> : (
        <>
          {tab === 'sheet' && (
            <>
              <div className="row toolbar">
                <select value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
                  <option value="">— เลือกงวด (สร้างงวดที่หน้า “สลิป”) —</option>
                  {base.periods.map((p) => <option key={p.id} value={p.id}>{p.name} · {PAYROLL_STATUS[p.payroll_status]}</option>)}
                </select>
              </div>
              {period && <WorksheetTab key={period.id} base={base} period={period} reloadBase={reloadBase} />}
            </>
          )}
          {tab === 'reports' && <ReportsTab base={base} reloadBase={reloadBase} />}
          {tab === 'diligence' && <DiligenceTab base={base} />}
          {tab === 'registers' && <RegistersTab base={base} />}
          {tab === 'setup' && <SetupTab base={base} isAdmin={employee?.role === 'admin'} reloadBase={reloadBase} />}
          {tab === 'legacy' && <LegacyTab isHr={isHr(employee)} />}
        </>
      )}
    </main>
  )
}
