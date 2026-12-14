// The employee's own face-data status, with a direct way to withdraw consent (no HR needed).
// Shown only to someone who has (or had) a face record. Withdrawal deletes the face templates at once.
import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { bangkokDate, dateText } from '../lib/time'

const day = (ts: string) => dateText(bangkokDate(new Date(ts)))

type Status = {
  consent_active: boolean; consented_at: string | null; notice_version: string | null
  enrollment_status: 'active' | 'pending_review' | null; templates: number; last_withdrawn_at: string | null
}

export function MyFaceConsent() {
  const [st, setSt] = useState<Status | null>(null)
  const [reason, setReason] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('face_my_status')
    setSt(error ? null : (data as Status))
  }, [])
  useEffect(() => { load() }, [load])

  if (!st || (!st.consent_active && !st.enrollment_status && !st.templates && !st.last_withdrawn_at)) return null

  async function withdraw() {
    if (!window.confirm('ถอนความยินยอมและลบข้อมูลใบหน้าของคุณทันที? หลังจากนี้ต้องลงเวลาด้วยวิธีอื่น (มือถือ + ตำแหน่ง หรือแจ้ง HR)')) return
    setBusy(true)
    const { error } = await supabase.rpc('face_withdraw_my_consent', { p_reason: reason || null })
    setBusy(false)
    setMsg(error ? { ok: false, text: error.message } : { ok: true, text: 'ถอนความยินยอมแล้ว ลบข้อมูลใบหน้าแล้ว' })
    setReason('')
    load()
  }

  return (
    <section className="card">
      <h2>ข้อมูลใบหน้า (ต้นแบบ)</h2>
      <dl className="kv">
        <dt>ความยินยอม</dt>
        <dd>{st.consent_active ? `ให้ไว้เมื่อ ${day(st.consented_at!)} (ประกาศฉบับ ${st.notice_version})` : 'ไม่มี / ถอนแล้ว'}</dd>
        <dt>ข้อมูลใบหน้า</dt>
        <dd>{st.templates > 0 ? `มี (${st.enrollment_status === 'pending_review' ? 'รอตรวจ' : 'ใช้งาน'})` : 'ไม่มี'}</dd>
        {st.last_withdrawn_at && <><dt>ถอนล่าสุด</dt><dd>{day(st.last_withdrawn_at)}</dd></>}
      </dl>
      {st.consent_active && <>
        <label>เหตุผล (ไม่บังคับ)<input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} /></label>
        <button className="danger" disabled={busy} onClick={withdraw}>ถอนความยินยอมและลบข้อมูลใบหน้า</button>
        <p className="muted small">มีผลทันที ไม่ต้องรอ HR การไม่ใช้ใบหน้าไม่มีผลต่อการจ้างงานหรือเงินเดือน</p>
      </>}
      {msg && <p className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
    </section>
  )
}
