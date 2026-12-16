// Per-person payroll settings, rates from the ฐานเงินเดือน sheet (P–W), formula status, item flags,
// statutory tables (SSO, welfare fund) with sources, diligence rates and opening streaks.
import { useCallback, useEffect, useState } from 'react'
import { FLAG, FORMULA_STATUS, loadHolidays, type Holiday, type ProfileRow } from '../../../lib/payroll/api'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

type Fund = { id: string; effective_from: string; employee_rate: number | null; employer_rate: number | null; base_note: string | null; rounding: string | null; remittance: string | null; sources: string; enabled: boolean; confirmed_note: string | null }
type Sso = { id: string; effective_from: string; effective_to: string | null; min_base: number; max_base: number; employee_rate: number; rounding: string; source: string }
type Opening = { id: string; employee_id: string; streak: number; as_of_round: string; note: string; entered_by: string | null; entered_at: string }
type DRule = { id: string; effective_from: string; tier1: number; tier2: number; tier3: number; note: string | null }
const DOW = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส']

export function SetupTab({ base, isAdmin, reloadBase }: { base: Base; isAdmin: boolean; reloadBase: () => Promise<void> }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [fund, setFund] = useState<Fund[]>([])
  const [sso, setSso] = useState<Sso[]>([])
  const [openings, setOpenings] = useState<Opening[]>([])
  const [rules, setRules] = useState<DRule[]>([])
  const [holidays, setHolidays] = useState<Holiday[]>([])
  const [hol, setHol] = useState({ date: '', name: '', note: '' })
  const [rate, setRate] = useState({ employee_id: '', effective_from: '', monthly_salary: '', daily_wage: '', allowance_per_day: '', skill_per_day: '', dirty_amount: '', position_amount: '', safety_amount: '', extras_total_w: '', source: 'ชีตฐานเงินเดือน 2569' })
  const [open, setOpen] = useState({ employee_id: '', streak: '0', as_of_round: '', note: '' })
  const [rule, setRule] = useState({ effective_from: '', tier1: '500', tier2: '750', tier3: '1000', note: '' })
  const [fnote, setFnote] = useState<Record<string, string>>({})
  const [fdate, setFdate] = useState<Record<string, string>>({})
  const people = new Map(base.people.map((p) => [p.id, p]))

  const load = useCallback(async () => {
    const [f, s, o, r] = await Promise.all([
      supabase.from('fund_settings').select('*').order('effective_from'),
      supabase.from('sso_rules').select('*').order('effective_from'),
      supabase.from('diligence_openings').select('*'),
      supabase.from('diligence_rules').select('*').order('effective_from', { ascending: false }),
    ])
    setHolidays(await loadHolidays().catch(() => []))
    setFund((f.data ?? []) as Fund[]); setSso((s.data ?? []) as Sso[]); setOpenings((o.data ?? []) as Opening[]); setRules((r.data ?? []) as DRule[])
  }, [])
  useEffect(() => { void load() }, [load])

  const done = async (q: PromiseLike<{ error: unknown }> | { error: unknown }, ok: string) => {
    const r = await q
    setMsg(r.error ? { ok: false, text: errorText(r.error) } : { ok: true, text: ok })
    if (!r.error) { await reloadBase(); await load() }
  }
  const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(/,/g, '')))
  const saveProfile = async (employee_id: string, patch: Partial<ProfileRow>) => {
    const cur = base.profiles.find((p) => p.employee_id === employee_id)
    const r = cur
      ? await supabase.from('payroll_profiles').update(patch).eq('employee_id', employee_id)
      : await supabase.from('payroll_profiles').insert({ employee_id, ...patch })
    await done(r, 'บันทึกการตั้งค่าแล้ว')
  }

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card wide">
        <h2>ผู้รับเงินรายบุคคล</h2>
        <p className="muted small">วิธีหักประกันสังคม/ภาษี/กองทุน ตั้งรายคนตามที่บัญชียืนยัน (ไม่ผูกกับประเภทพนักงาน) · รปภ. = กรอกยอดที่ตรวจแล้วเท่านั้น</p>
        <table className="small">
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>กลุ่ม</th><th>ฐาน</th><th>วันหยุดประจำสัปดาห์</th><th>สิทธิค่าจ้างวันหยุด</th><th>ประกันสังคม</th><th>ภาษี</th><th>กองทุน</th><th>เบี้ยขยัน</th><th>จ่ายโดย</th><th>หมายเหตุยืนยัน</th></tr></thead>
          <tbody>{base.people.filter((p) => p.active).map((p) => {
            const pr = base.profiles.find((x) => x.employee_id === p.id)
            const sel = <K extends keyof ProfileRow>(k: K, opts: [string, string][]) => (
              <select value={String(pr?.[k] ?? '')} onChange={(e) => saveProfile(p.id, { [k]: e.target.value === '' ? null : e.target.value } as Partial<ProfileRow>)}>
                {!pr && <option value="">—</option>}
                {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>)
            return (
              <tr key={p.id}><td>{p.employee_code}</td><td>{p.full_name}</td>
                <td>{sel('pay_group', [['general', 'ทั่วไป'], ['security_guard', 'รปภ.'], ['contractor', 'ผู้รับเหมา'], ['intern', 'นักศึกษาฝึกงาน'], ['other', 'อื่นๆ']])}</td>
                <td>{sel('pay_basis', [['monthly', 'รายเดือน'], ['daily', 'รายวัน'], ['manual', 'กรอกเอง']])}</td>
                <td>{pr && <div className="days">{DOW.map((d, i) => {
                  const days = pr.rest_weekdays ?? [base.restDow]
                  return <label key={i} className="check"><input type="checkbox" checked={days.includes(i)} onChange={(e) => saveProfile(p.id, { rest_weekdays: e.target.checked ? [...days, i].sort() : days.filter((x) => x !== i) })} />{d}</label>
                })}</div>}</td>
                <td>{pr && <select value={pr.holiday_pay_entitled === null ? '' : String(pr.holiday_pay_entitled)} onChange={(e) => saveProfile(p.id, { holiday_pay_entitled: e.target.value === '' ? null : e.target.value === 'true' })}>
                  <option value="">รอยืนยัน</option><option value="true">มีสิทธิ (D1)</option><option value="false">ไม่มีสิทธิ (D2)</option></select>}</td>
                <td>{sel('sso_mode', [['unconfirmed', 'รอยืนยัน'], ['deduct', 'หัก'], ['none', 'ไม่หัก']])}</td>
                <td>{sel('tax_mode', [['unconfirmed', 'รอยืนยัน'], ['manual', 'กรอกยอดที่ตรวจ'], ['none', 'ไม่หัก']])}</td>
                <td>{sel('fund_mode', [['unconfirmed', 'รอยืนยัน'], ['member', 'เข้าร่วม'], ['not_member', 'ไม่เข้าร่วม']])}</td>
                <td>{sel('diligence_mode', [['unconfirmed', 'รอยืนยัน'], ['eligible', 'มีสิทธิ'], ['not_eligible', 'ไม่มีสิทธิ']])}</td>
                <td>{sel('payment_method', [['transfer', 'โอน'], ['cash', 'เงินสด']])}</td>
                <td><input defaultValue={pr?.confirmed_note ?? ''} onBlur={(e) => pr && e.target.value !== (pr.confirmed_note ?? '') && saveProfile(p.id, { confirmed_note: e.target.value || null })} /></td>
              </tr>)
          })}</tbody>
        </table>
      </section>

      <section className="card wide">
        <h2>วันหยุดบริษัท</h2>
        <p className="muted small">HR กรอกเอง ไม่มีวันหยุดตั้งไว้ให้ · ใช้แยก “ทำงานวันหยุด” ออกจากวันทำงานปกติเมื่อดึงข้อมูลสแกน · แก้ไม่ได้ถ้าวันนั้นอยู่ในงวดที่ตรวจ/ปิด/จ่ายแล้ว</p>
        <div className="row">
          <input type="date" value={hol.date} onChange={(e) => setHol({ ...hol, date: e.target.value })} />
          <input placeholder="ชื่อวันหยุด" value={hol.name} onChange={(e) => setHol({ ...hol, name: e.target.value })} />
          <input placeholder="หมายเหตุ (ถ้ามี)" value={hol.note} onChange={(e) => setHol({ ...hol, note: e.target.value })} />
          <button className="primary" disabled={!hol.date || !hol.name.trim()} onClick={() => done(supabase.rpc('set_company_holiday', { p_date: hol.date, p_name: hol.name, p_note: hol.note || null }), 'บันทึกวันหยุดแล้ว')}>บันทึกวันหยุด</button>
        </div>
        <table className="small">
          <thead><tr><th>วันที่</th><th>ชื่อ</th><th>หมายเหตุ</th><th /></tr></thead>
          <tbody>
            {holidays.length === 0 && <tr><td colSpan={4} className="muted">ยังไม่มีวันหยุด</td></tr>}
            {holidays.map((h) => (
              <tr key={h.id}><td>{dateText(h.holiday_date)}</td><td>{h.name}</td><td>{h.note ?? ''}</td>
                <td><button className="link" onClick={() => done(supabase.rpc('set_company_holiday', { p_date: h.holiday_date, p_name: null, p_remove: true }), 'ลบวันหยุดแล้ว')}>ลบ</button></td></tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="card wide">
        <h2>อัตรารายคน (ชีตฐานเงินเดือน P–W)</h2>
        <p className="muted small">P เงินเดือน · Q รายวัน · R เบี้ยเลี้ยง/วัน · S ค่าทักษะ/วัน · T สกปรก · U ตำแหน่ง · V เซฟตี้ (T/U/V รอตรวจเงื่อนไข) · W ใช้ตรวจเท่านั้น ต้องเท่ากับ R+S+T+U+V · เปลี่ยนอัตรา = เพิ่มแถวใหม่พร้อมวันมีผล</p>
        <table className="small"><thead><tr><th>พนักงาน</th><th>มีผล</th><th>P</th><th>Q</th><th>R</th><th>S</th><th>T</th><th>U</th><th>V</th><th>W</th><th>ที่มา</th></tr></thead>
          <tbody>{base.rates.map((r) => <tr key={r.id}><td>{people.get(r.employee_id)?.employee_code}</td><td>{dateText(r.effective_from)}</td>
            <td>{r.monthly_salary ?? ''}</td><td>{r.daily_wage ?? ''}</td><td>{r.allowance_per_day ?? ''}</td><td>{r.skill_per_day ?? ''}</td><td>{r.dirty_amount ?? ''}</td><td>{r.position_amount ?? ''}</td><td>{r.safety_amount ?? ''}</td><td>{r.extras_total_w ?? ''}</td><td>{r.source}</td></tr>)}</tbody></table>
        <div className="row small">
          <select value={rate.employee_id} onChange={(e) => setRate({ ...rate, employee_id: e.target.value })}><option value="">— พนักงาน —</option>{base.people.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.employee_code} {p.full_name}</option>)}</select>
          <input type="date" value={rate.effective_from} onChange={(e) => setRate({ ...rate, effective_from: e.target.value })} />
          {(['monthly_salary', 'daily_wage', 'allowance_per_day', 'skill_per_day', 'dirty_amount', 'position_amount', 'safety_amount', 'extras_total_w'] as const).map((k, i) => (
            <input key={k} placeholder={'PQRSTUVW'[i]} inputMode="decimal" style={{ width: 70 }} value={rate[k]} onChange={(e) => setRate({ ...rate, [k]: e.target.value })} />))}
          <input value={rate.source} onChange={(e) => setRate({ ...rate, source: e.target.value })} />
          <button className="primary" onClick={() => done(supabase.from('pay_rates').insert({ ...rate, monthly_salary: num(rate.monthly_salary), daily_wage: num(rate.daily_wage), allowance_per_day: num(rate.allowance_per_day), skill_per_day: num(rate.skill_per_day), dirty_amount: num(rate.dirty_amount), position_amount: num(rate.position_amount), safety_amount: num(rate.safety_amount), extras_total_w: num(rate.extras_total_w) }), 'เพิ่มอัตราแล้ว')}>เพิ่มอัตรา</button>
        </div>
      </section>

      <section className="card wide">
        <h2>สถานะสูตร</h2>
        <p className="muted small">สูตรที่ยังไม่ “เปิดใช้” ใช้กับเงินจริงไม่ได้ ระบบแสดงค่าแนะนำให้ตรวจแล้วกรอกเอง · ผู้ดูแลระบบเปิดใช้ได้เมื่อมีหมายเหตุว่าใครยืนยัน</p>
        <table className="small"><thead><tr><th>รหัส</th><th>สูตร</th><th>สถานะ</th><th>เริ่มใช้</th><th>แหล่งกฎหมาย</th><th>หมายเหตุ</th>{isAdmin && <th />}</tr></thead>
          <tbody>{base.formulas.map((f) => <tr key={f.code}><td>{f.code}</td><td>{f.title}</td><td className={f.status === 'enabled' ? 'ok' : 'warn'}>{FORMULA_STATUS[f.status]}</td><td>{f.effective_from ? dateText(f.effective_from) : '—'}</td><td>{f.legal_source}</td><td>{f.enabled_note ?? f.note}</td>
            {isAdmin && <td><input placeholder="ใครยืนยัน เมื่อไร" value={fnote[f.code] ?? ''} onChange={(e) => setFnote({ ...fnote, [f.code]: e.target.value })} />
              {f.code === 'W2' && <label className="small">วันเริ่มใช้<input type="date" value={fdate[f.code] ?? ''} onChange={(e) => setFdate({ ...fdate, [f.code]: e.target.value })} /></label>}
              <select value="" onChange={(e) => e.target.value && done(supabase.rpc('set_formula_status', { p_code: f.code, p_status: e.target.value, p_note: fnote[f.code] ?? '', p_effective_from: fdate[f.code] || null }), 'เปลี่ยนสถานะสูตรแล้ว')}>
                <option value="">เปลี่ยนเป็น…</option><option value="enabled">เปิดใช้</option><option value="needs_confirmation">รอยืนยัน</option><option value="pending">รอตรวจเงื่อนไข</option></select></td>}
          </tr>)}</tbody></table>
      </section>

      <section className="card wide">
        <h2>รายการรายได้/รายการหัก</h2>
        <p className="muted small">แต่ละรายการมีเงื่อนไขแยก: เข้าฐาน OT / ฐานประกันสังคม / เงินได้ภาษี / ฐานกองทุน ไม่รวมเงื่อนไขกัน</p>
        <table className="small"><thead><tr><th>รหัส</th><th>ชื่อ</th><th>ประเภท</th><th>สูตร</th><th>ฐาน OT</th><th>ฐาน ปกส.</th><th>ภาษี</th><th>ฐานกองทุน</th><th>เงื่อนไข</th></tr></thead>
          <tbody>{base.items.map((i) => {
            const flag = (k: 'in_ot_base' | 'in_sso_base' | 'taxable' | 'in_fund_base') => isAdmin
              ? <select value={i[k]} onChange={(e) => done(supabase.from('pay_items').update({ [k]: e.target.value }).eq('code', i.code), 'บันทึกแล้ว')}>{Object.entries(FLAG).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              : <span className={i[k] === 'pending' ? 'warn' : ''}>{FLAG[i[k]]}</span>
            return <tr key={i.code}><td>{i.code}</td><td>{i.name}</td><td>{i.kind === 'income' ? 'รายได้' : i.kind === 'deduction' ? 'รายการหัก' : 'นายจ้างจ่าย'}</td><td>{i.formula_code ?? '—'}</td>
              <td>{flag('in_ot_base')}</td><td>{flag('in_sso_base')}</td><td>{flag('taxable')}</td><td>{flag('in_fund_base')}</td><td>{i.condition_note}</td></tr>
          })}</tbody></table>
      </section>

      <section className="card wide">
        <h2>ประกันสังคม (ตามวันมีผล)</h2>
        <table className="small"><thead><tr><th>มีผล</th><th>ฐานต่ำสุด</th><th>ฐานสูงสุด</th><th>อัตรา</th><th>ปัดเศษ</th><th>ที่มา</th></tr></thead>
          <tbody>{sso.map((s) => <tr key={s.id}><td>{dateText(s.effective_from)} – {s.effective_to ? dateText(s.effective_to) : 'ไม่กำหนด'}</td><td>{Number(s.min_base).toLocaleString('th-TH')}</td><td>{Number(s.max_base).toLocaleString('th-TH')}</td><td>{Number(s.employee_rate) * 100}%</td><td>ม.46 (≥ 50 สตางค์ปัดเป็น 1 บาท)</td><td>{s.source}</td></tr>)}</tbody></table>
      </section>

      <section className="card wide">
        <h2>กองทุนสงเคราะห์ลูกจ้าง</h2>
        <p className="warn small">ปิดอยู่ ไม่หักจริงจนกว่าบัญชียืนยันฐานค่าจ้างที่ยังค้าง ผู้เข้าข่ายรายคน และการปัดเศษ · เงินสะสมลูกจ้างหักจากสุทธิ เงินสมทบนายจ้างเป็นค่าใช้จ่ายบริษัท ไม่หักจากสุทธิ</p>
        <h3>ตารางยืนยันฐานกองทุน (ไม่ใช้เพดานฐานประกันสังคม)</h3>
        <table className="small"><thead><tr><th>รายการ</th><th>รวมในฐานกองทุน</th><th>หลักเกณฑ์/สถานะ</th></tr></thead>
          <tbody>{['WAGE_MONTHLY', 'WAGE_DAILY', 'ALLOWANCE', 'SKILL', 'OT_WORKDAY', 'HOLIDAY_WORK', 'HOLIDAY_OT', 'PHONE', 'DIRTY', 'POSITION', 'SAFETY', 'DILIGENCE'].map((c) => {
            const i = base.items.find((x) => x.code === c)
            if (!i) return null
            return <tr key={c}><td>{i.name}</td><td className={i.in_fund_base === 'pending' ? 'warn' : ''}>{FLAG[i.in_fund_base]}</td>
              <td>{['WAGE_MONTHLY', 'WAGE_DAILY', 'ALLOWANCE', 'SKILL'].includes(c) ? 'บัญชียืนยัน (ค่าแรง + เบี้ยเลี้ยง + ค่าทักษะ)' : 'ยังไม่ได้ตอบชัด ถือว่ายังไม่ยืนยัน'}</td></tr>
          })}</tbody></table>
        {fund.map((f) => <div key={f.id} className="small">
          <p><b>มีผล {dateText(f.effective_from)}</b> · ลูกจ้าง {f.employee_rate !== null ? `${Number(f.employee_rate) * 100}%` : 'รอยืนยัน'} · นายจ้าง {f.employer_rate !== null ? `${Number(f.employer_rate) * 100}%` : 'รอยืนยัน'} · ปัดเศษ {f.rounding ?? 'รอยืนยัน'} · นำส่ง {f.remittance ?? 'รอยืนยัน'} · {f.enabled ? <span className="ok">เปิดใช้</span> : <span className="warn">ปิด</span>}</p>
          <p>ฐานค่าจ้าง: {f.base_note}</p>
          <p className="muted">แหล่งที่มา: {f.sources}</p>
        </div>)}
      </section>

      <section className="card wide">
        <h2>เบี้ยขยัน: อัตรา (เวอร์ชันตามวันมีผล) และยอดยกมา</h2>
        <table className="small"><thead><tr><th>มีผลรอบตั้งแต่</th><th>รอบที่ 1</th><th>รอบที่ 2</th><th>รอบที่ 3 ขึ้นไป</th><th>หมายเหตุ</th></tr></thead>
          <tbody>{rules.map((r) => <tr key={r.id}><td>{dateText(r.effective_from)}</td><td>{r.tier1}</td><td>{r.tier2}</td><td>{r.tier3}</td><td>{r.note}</td></tr>)}</tbody></table>
        {isAdmin && <div className="row small">
          <input type="date" value={rule.effective_from} onChange={(e) => setRule({ ...rule, effective_from: e.target.value })} />
          {(['tier1', 'tier2', 'tier3'] as const).map((k) => <input key={k} inputMode="decimal" style={{ width: 80 }} value={rule[k]} onChange={(e) => setRule({ ...rule, [k]: e.target.value })} />)}
          <input placeholder="หมายเหตุ" value={rule.note} onChange={(e) => setRule({ ...rule, note: e.target.value })} />
          <button className="secondary" onClick={() => done(supabase.from('diligence_rules').insert({ ...rule, tier1: num(rule.tier1), tier2: num(rule.tier2), tier3: num(rule.tier3) }), 'เพิ่มอัตราเวอร์ชันใหม่แล้ว')}>เพิ่มเวอร์ชัน</button>
        </div>}
        <h3>ยอดยกมา (จำนวนรอบที่ผ่านติดต่อกันก่อนเริ่มใช้ระบบ)</h3>
        <table className="small"><thead><tr><th>พนักงาน</th><th>ติดต่อกัน</th><th>ณ รอบ</th><th>หมายเหตุ</th><th>บันทึกเมื่อ</th></tr></thead>
          <tbody>{openings.map((o) => <tr key={o.id}><td>{people.get(o.employee_id)?.employee_code} {people.get(o.employee_id)?.full_name}</td><td>{o.streak}</td><td>{o.as_of_round.slice(0, 7)}</td><td>{o.note}</td><td>{o.entered_at.slice(0, 10)} · {people.get(o.entered_by ?? '')?.employee_code ?? ''}</td></tr>)}</tbody></table>
        <div className="row small">
          <select value={open.employee_id} onChange={(e) => setOpen({ ...open, employee_id: e.target.value })}><option value="">— พนักงาน —</option>{base.profiles.filter((p) => p.pay_group !== 'security_guard').map((p) => <option key={p.employee_id} value={p.employee_id}>{people.get(p.employee_id)?.employee_code} {people.get(p.employee_id)?.full_name}</option>)}</select>
          <input inputMode="numeric" style={{ width: 60 }} value={open.streak} onChange={(e) => setOpen({ ...open, streak: e.target.value })} />
          <label>รอบอ้างอิง<input type="month" value={open.as_of_round} onChange={(e) => setOpen({ ...open, as_of_round: e.target.value })} /></label>
          <input placeholder="ที่มา เช่น ไฟล์ WEEK2 พ.ย." value={open.note} onChange={(e) => setOpen({ ...open, note: e.target.value })} />
          <button className="secondary" onClick={() => {
            const cur = openings.find((o) => o.employee_id === open.employee_id)
            const row = { streak: Number(open.streak), as_of_round: open.as_of_round + '-01', note: open.note }
            void done((cur ? supabase.from('diligence_openings').update(row).eq('id', cur.id) : supabase.from('diligence_openings').insert({ employee_id: open.employee_id, ...row })), 'บันทึกยอดยกมาแล้ว (เก็บประวัติการแก้ไข)')
          }}>บันทึก</button>
        </div>
      </section>
    </>
  )
}
