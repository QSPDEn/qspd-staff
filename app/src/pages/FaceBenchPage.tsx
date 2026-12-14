// /face-bench: measures the face engine ON THIS DEVICE (for the real iPhone 7 test). No login, nothing is uploaded:
// the volunteer templates live in this page's memory only and are gone on reload.
import { useEffect, useRef, useState } from 'react'
import { FaceCamera, type FaceCameraHandle } from '../components/FaceCamera'
import { detectFrame, loadEngine, memoryMb, MODEL_ID, type LoadInfo } from '../lib/face/engine'
import { checkFrame, ISSUE_TEXT } from '../lib/face/quality'
import { cosine } from '../lib/face/synthetic'

type Person = { label: string; templates: number[][] }
type Trial = { at: string; truth: string; best: string; bestScore: number; secondScore: number | null; verdict: string; ms: number }

const MIN_SIM = 0.75
const MIN_MARGIN = 0.08

function pct(xs: number[], p: number) {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

export function FaceBenchPage() {
  const cam = useRef<FaceCameraHandle>(null)
  const [load, setLoad] = useState<LoadInfo | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [times, setTimes] = useState<number[]>([])
  const [last, setLast] = useState<string>('')
  const [people, setPeople] = useState<Person[]>([])
  const [label, setLabel] = useState('')
  const [truth, setTruth] = useState('')
  const [trials, setTrials] = useState<Trial[]>([])
  const [running, setRunning] = useState(true)
  const [startedAt] = useState(Date.now())
  const lastEmb = useRef<number[] | null>(null)
  const lastMs = useRef(0)

  useEffect(() => { loadEngine(setLoad).catch((e) => setLoadErr(String(e))) }, [])

  useEffect(() => {
    if (!load || !running) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      const video = cam.current?.video
      if (!stop && video && video.readyState >= 2) {
        try {
          const f = await detectFrame(video)
          lastMs.current = f.ms
          setTimes((t) => [...t.slice(-199), f.ms])
          const q = checkFrame(f)
          const face = f.faces[0]
          lastEmb.current = q.faceCount === 1 && face?.embedding ? face.embedding : null
          setLast(q.faceCount === 1
            ? `ใบหน้า 1 · score ${face.score.toFixed(2)} · yaw ${face.yaw.toFixed(2)} · pitch ${face.pitch.toFixed(2)} · แสง ${face.brightness.toFixed(2)} · antispoof ${face.real?.toFixed(2) ?? '-'} · liveness ${face.live?.toFixed(2) ?? '-'} · ${q.passed ? 'ผ่าน' : ISSUE_TEXT[q.issues[0]]}`
            : `ใบหน้า ${q.faceCount}`)
        } catch (e) {
          setLast(`error: ${e instanceof Error ? e.message : e}`)
        }
      }
      if (!stop) timer = setTimeout(tick, 150)
    }
    tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [load, running])

  function addSample() {
    if (!lastEmb.current || !label.trim()) return
    const emb = lastEmb.current
    setPeople((ps) => {
      const p = ps.find((x) => x.label === label.trim())
      if (p) return ps.map((x) => (x === p ? { ...x, templates: [...x.templates, emb] } : x))
      return [...ps, { label: label.trim(), templates: [emb] }]
    })
  }

  function trial() {
    const emb = lastEmb.current
    if (!emb || people.length === 0) return
    const scores = people.map((p) => ({ label: p.label, score: Math.max(...p.templates.map((t) => cosine(emb, t))) }))
      .sort((a, b) => b.score - a.score)
    const best = scores[0]
    const second = scores[1]
    const verdict = best.score < MIN_SIM ? 'ไม่พบ' : second && best.score - second.score < MIN_MARGIN ? 'ไม่แน่ใจ' : best.label
    setTrials((t) => [...t, {
      at: new Date().toLocaleTimeString('th-TH'), truth: truth || '(ไม่ได้ลงทะเบียน)', best: best.label,
      bestScore: best.score, secondScore: second?.score ?? null, verdict, ms: lastMs.current,
    }])
  }

  const accepted = trials.filter((t) => t.verdict !== 'ไม่พบ' && t.verdict !== 'ไม่แน่ใจ')
  const falseAccept = accepted.filter((t) => t.verdict !== t.truth).length
  const genuine = trials.filter((t) => people.some((p) => p.label === t.truth))
  const falseReject = genuine.filter((t) => t.verdict !== t.truth).length
  const ua = navigator.userAgent
  const report = [
    `QSPD face bench · ${new Date().toISOString()}`,
    `UA: ${ua}`,
    `model: ${MODEL_ID} · backend: ${load?.backend ?? '-'} · ${load?.webgl ?? 'no webgl'} · load ${load?.ms ?? '-'} ms`,
    `frames: ${times.length} (last 200) · median ${pct(times, 50)} ms · p90 ${pct(times, 90)} ms · max ${Math.max(0, ...times)} ms`,
    `uptime: ${Math.round((Date.now() - startedAt) / 60000)} min · JS heap: ${memoryMb() ?? 'n/a (Safari)'} MB`,
    `trials: ${trials.length} · accepted ${accepted.length} · false accept ${falseAccept} · genuine ${genuine.length} · false reject ${falseReject}`,
    `thresholds: sim >= ${MIN_SIM}, margin >= ${MIN_MARGIN}`,
    ...trials.map((t) => `${t.at}\ttruth=${t.truth}\tresult=${t.verdict}\tbest=${t.best} ${t.bestScore.toFixed(3)}\tsecond=${t.secondScore?.toFixed(3) ?? '-'}\t${t.ms}ms`),
  ].join('\n')

  return (
    <main className="page">
      <h1>ทดสอบเครื่อง: สแกนใบหน้า</h1>
      <p className="proto-banner">หน้านี้ไม่ส่งข้อมูลใด ๆ ออกจากเครื่อง ข้อมูลทดสอบหายเมื่อรีโหลด ใช้กับอาสาสมัครที่ยินยอมเท่านั้น</p>
      <p className="small muted">{ua}</p>
      {loadErr && <p className="error">โหลดโมเดลไม่ได้: {loadErr}</p>}
      <p>{load ? `โหลดโมเดล ${load.ms} ms · backend ${load.backend} · ${load.webgl ?? 'ไม่มี WebGL'}` : 'กำลังโหลดโมเดล…'}</p>
      <FaceCamera ref={cam} />
      <p className="small">{last}</p>
      <p>เวลาตรวจต่อเฟรม: กลาง {pct(times, 50)} ms · p90 {pct(times, 90)} ms · {times.length} เฟรม</p>
      <button className="secondary" onClick={() => setRunning((r) => !r)}>{running ? 'หยุด' : 'เริ่ม'}</button>

      <section className="card">
        <h2>1) ลงทะเบียนอาสาสมัคร (ในหน่วยความจำเท่านั้น)</h2>
        <div className="row wrap">
          <input placeholder="ชื่อเล่น/รหัสทดสอบ" value={label} onChange={(e) => setLabel(e.target.value)} />
          <button className="primary" onClick={addSample}>เก็บตัวอย่างจากเฟรมนี้</button>
        </div>
        <p className="small muted">{people.map((p) => `${p.label} (${p.templates.length})`).join(', ') || 'ยังไม่มี'}</p>
      </section>
      <section className="card">
        <h2>2) ทดลองจับคู่</h2>
        <div className="row wrap">
          <select value={truth} onChange={(e) => setTruth(e.target.value)}>
            <option value="">คนที่ยืนอยู่คือ… (ไม่ได้ลงทะเบียน / รูปปลอม)</option>
            {people.map((p) => <option key={p.label} value={p.label}>{p.label}</option>)}
          </select>
          <button className="primary" onClick={trial}>บันทึกผลจากเฟรมนี้</button>
        </div>
        <p>ครั้งทดลอง {trials.length} · รับคนผิด {falseAccept} · ปฏิเสธคนถูก {falseReject}/{genuine.length}</p>
      </section>
      <section className="card">
        <h2>3) คัดลอกผล</h2>
        <textarea readOnly value={report} rows={8} style={{ width: '100%', fontSize: 11 }} />
        <button className="secondary" onClick={() => navigator.clipboard?.writeText(report)}>คัดลอก</button>
      </section>
    </main>
  )
}
