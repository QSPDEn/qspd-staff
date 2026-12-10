import { useEffect, useState, type FormEvent } from 'react'
import { getPosition, mapsLink, type Site } from '../../lib/geo'
import { supabase } from '../../lib/supabase'
import { errorText } from '../../lib/text'

type Form = { id?: string; name: string; latitude: string; longitude: string; radius_m: string; max_accuracy_m: string; active: boolean }
const empty: Form = { name: '', latitude: '', longitude: '', radius_m: '150', max_accuracy_m: '100', active: true }

export function SitesPage() {
  const [sites, setSites] = useState<Site[]>([])
  const [form, setForm] = useState<Form | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)

  async function load() {
    const { data, error } = await supabase.from('work_sites').select('*').order('name')
    if (error) setError(errorText(error))
    setSites((data ?? []) as Site[])
  }
  useEffect(() => { load() }, [])

  async function here() {
    if (!form) return
    setLocating(true)
    try {
      const p = await getPosition()
      setForm({ ...form, latitude: p.lat.toFixed(6), longitude: p.lng.toFixed(6) })
      if (p.accuracy > 30) setError(`ตำแหน่งที่ได้แม่นยำ ±${Math.round(p.accuracy)} ม. ควรยืนตรงกลางพื้นที่แล้วกดใหม่ หรือกรอกพิกัดจาก Google Maps`)
    } catch (e) {
      setError(errorText(e))
    }
    setLocating(false)
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!form) return
    setError(null)
    const row = {
      name: form.name.trim(),
      latitude: Number(form.latitude),
      longitude: Number(form.longitude),
      radius_m: Number(form.radius_m),
      max_accuracy_m: Number(form.max_accuracy_m),
      active: form.active,
    }
    if (![row.latitude, row.longitude, row.radius_m, row.max_accuracy_m].every(Number.isFinite)) {
      return setError('กรุณากรอกตัวเลขให้ครบ')
    }
    const res = form.id
      ? await supabase.from('work_sites').update(row).eq('id', form.id)
      : await supabase.from('work_sites').insert(row)
    if (res.error) return setError(errorText(res.error))
    setForm(null)
    load()
  }

  return (
    <main className="wide">
      <h1>สถานที่ลงเวลา</h1>
      <p className="muted">พนักงานลงเวลาได้เมื่ออยู่ในรัศมีของสถานที่ที่เปิดใช้ ถ้ากำหนดสถานที่ประจำให้พนักงาน จะลงเวลาได้เฉพาะที่นั้น</p>
      {error && <p className="error">{error}</p>}
      {!form && <button className="primary" onClick={() => { setError(null); setForm(empty) }}>+ เพิ่มสถานที่</button>}
      {form && (
        <form className="card" onSubmit={save}>
          <label>ชื่อสถานที่<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></label>
          <div className="row">
            <label>ละติจูด<input inputMode="decimal" value={form.latitude} onChange={(e) => setForm({ ...form, latitude: e.target.value })} required /></label>
            <label>ลองจิจูด<input inputMode="decimal" value={form.longitude} onChange={(e) => setForm({ ...form, longitude: e.target.value })} required /></label>
          </div>
          <button type="button" className="secondary" onClick={here} disabled={locating}>{locating ? 'กำลังหาตำแหน่ง…' : 'ใช้ตำแหน่งปัจจุบันของฉัน'}</button>
          <div className="row">
            <label>รัศมีที่อนุญาต (เมตร, 20–5000)<input type="number" min={20} max={5000} value={form.radius_m} onChange={(e) => setForm({ ...form, radius_m: e.target.value })} /></label>
            <label>ความแม่นยำ GPS ที่ยอมรับ (± เมตร)<input type="number" min={5} max={1000} value={form.max_accuracy_m} onChange={(e) => setForm({ ...form, max_accuracy_m: e.target.value })} /></label>
          </div>
          <label className="check"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> เปิดใช้</label>
          <div className="row">
            <button type="button" className="secondary" onClick={() => setForm(null)}>ยกเลิก</button>
            <button className="primary">บันทึก</button>
          </div>
        </form>
      )}
      <table>
        <thead><tr><th>ชื่อ</th><th>พิกัด</th><th>รัศมี</th><th>ความแม่นยำ</th><th>สถานะ</th><th></th></tr></thead>
        <tbody>
          {sites.map((s) => (
            <tr key={s.id} className={s.active ? '' : 'muted'}>
              <td>{s.name}</td>
              <td><a href={mapsLink(s.latitude, s.longitude)} target="_blank" rel="noreferrer">{s.latitude.toFixed(5)}, {s.longitude.toFixed(5)}</a></td>
              <td>{s.radius_m} ม.</td>
              <td>±{s.max_accuracy_m} ม.</td>
              <td>{s.active ? 'เปิดใช้' : 'ปิด'}</td>
              <td><button className="link" onClick={() => setForm({ id: s.id, name: s.name, latitude: String(s.latitude), longitude: String(s.longitude), radius_m: String(s.radius_m), max_accuracy_m: String(s.max_accuracy_m), active: s.active })}>แก้ไข</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  )
}
