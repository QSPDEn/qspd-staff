import type { ClockKind } from './text'

export type AttendanceLog = {
  id: string
  employee_id: string
  kind: ClockKind
  status: 'accepted' | 'rejected'
  reject_reason: string | null
  recorded_at: string
  work_date: string
  latitude: number
  longitude: number
  accuracy_m: number
  site_id: string | null
  distance_m: number | null
  selfie_path: string
  voided_at: string | null
  void_reason: string | null
  work_start_time: string | null
  late_seconds: number | null
  selfie_deleted_at: string | null
}

export const counts = (l: AttendanceLog) => l.status === 'accepted' && !l.voided_at

/** Suggest the next action from today's logs: "in" until an accepted in exists after the last accepted out. */
export function nextKind(todayLogs: AttendanceLog[]): ClockKind {
  const valid = todayLogs.filter(counts).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
  const last = valid[valid.length - 1]
  return last?.kind === 'in' ? 'out' : 'in'
}

export type DaySummary = {
  firstIn: string | null
  firstInLateSeconds: number | null
  lastOut: string | null
  rejected: number
  voided: number
}

export function summarize(logs: AttendanceLog[]): DaySummary {
  const valid = logs.filter(counts).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
  const first = valid.find((l) => l.kind === 'in')
  return {
    firstIn: first?.recorded_at ?? null,
    firstInLateSeconds: first?.late_seconds ?? null,
    lastOut: [...valid].reverse().find((l) => l.kind === 'out')?.recorded_at ?? null,
    rejected: logs.filter((l) => l.status === 'rejected').length,
    voided: logs.filter((l) => l.voided_at).length,
  }
}

/** "ตรงเวลา" or "สาย 5 นาที 3 วินาที". Lateness is informational only; nothing is deducted. */
export function lateText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return ''
  if (seconds <= 0) return 'ตรงเวลา'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  return 'สาย ' + [h && `${h} ชม.`, m && `${m} นาที`, s && `${s} วินาที`].filter(Boolean).join(' ')
}

export const SELFIE_EXPIRED = 'รูปหมดอายุการจัดเก็บ'

/** Paths that still have a file in storage (deleted selfies are skipped). */
export const livePaths = (logs: AttendanceLog[]) => logs.filter((l) => !l.selfie_deleted_at).map((l) => l.selfie_path)
