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
}

export const counts = (l: AttendanceLog) => l.status === 'accepted' && !l.voided_at

/** Suggest the next action from today's logs: "in" until an accepted in exists after the last accepted out. */
export function nextKind(todayLogs: AttendanceLog[]): ClockKind {
  const valid = todayLogs.filter(counts).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
  const last = valid[valid.length - 1]
  return last?.kind === 'in' ? 'out' : 'in'
}

export type DaySummary = { firstIn: string | null; lastOut: string | null; rejected: number; voided: number }

export function summarize(logs: AttendanceLog[]): DaySummary {
  const valid = logs.filter(counts).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
  return {
    firstIn: valid.find((l) => l.kind === 'in')?.recorded_at ?? null,
    lastOut: [...valid].reverse().find((l) => l.kind === 'out')?.recorded_at ?? null,
    rejected: logs.filter((l) => l.status === 'rejected').length,
    voided: logs.filter((l) => l.voided_at).length,
  }
}
