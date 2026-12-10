import { describe, expect, it } from 'vitest'
import { lateText, nextKind, summarize, type AttendanceLog } from '../../src/lib/attendance'
import { checkSites, distanceM, type Site } from '../../src/lib/geo'
import { codeEmail, loginEmail } from '../../src/lib/loginEmail'
import { addDays, bangkokDate } from '../../src/lib/time'

const site: Site = { id: 's1', name: 'HQ', latitude: 13.7563, longitude: 100.5018, radius_m: 150, max_accuracy_m: 100, active: true }

describe('distanceM', () => {
  it('is 0 at the same point and ~111 m per 0.001° latitude', () => {
    expect(distanceM({ lat: 13.7563, lng: 100.5018 }, { lat: 13.7563, lng: 100.5018 })).toBe(0)
    expect(distanceM({ lat: 13.7563, lng: 100.5018 }, { lat: 13.7573, lng: 100.5018 })).toBeCloseTo(111.2, 0)
  })
})

describe('checkSites', () => {
  const at = (lat: number, accuracy = 10) => ({ lat, lng: 100.5018, accuracy, at: 0 })
  it('accepts inside the radius', () => expect(checkSites(at(13.7570), [site], null).ok).toBe(true))
  it('rejects outside the radius', () => expect(checkSites(at(13.7600), [site], null)).toMatchObject({ ok: false, reason: 'outside_area' }))
  it('rejects imprecise positions', () => expect(checkSites(at(13.7563, 250), [site], null)).toMatchObject({ ok: false, reason: 'low_accuracy' }))
  it('honours an assigned site and inactive sites', () => {
    expect(checkSites(at(13.7563), [site], 'other')).toMatchObject({ ok: false, reason: 'no_site' })
    expect(checkSites(at(13.7563), [{ ...site, active: false }], null)).toMatchObject({ ok: false, reason: 'no_site' })
  })
})

describe('login e-mail', () => {
  it('maps employee codes to the login domain and keeps e-mails', () => {
    expect(loginEmail(' E001 ', 'staff.qspd.local')).toBe('e001@staff.qspd.local')
    expect(loginEmail('A@B.com', 'x')).toBe('a@b.com')
    expect(codeEmail('ก001', 'x')).toBeNull()
  })
})

describe('time', () => {
  it('uses the Bangkok date (UTC+7)', () => {
    expect(bangkokDate(new Date('2026-12-10T16:59:00Z'))).toBe('2026-12-10')
    expect(bangkokDate(new Date('2026-12-10T17:00:00Z'))).toBe('2026-12-11')
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30')
  })
})

describe('attendance helpers', () => {
  const log = (kind: 'in' | 'out', t: string, extra: Partial<AttendanceLog> = {}): AttendanceLog => ({
    id: t, employee_id: 'e', kind, status: 'accepted', reject_reason: null, recorded_at: t, work_date: '2026-12-10',
    latitude: 0, longitude: 0, accuracy_m: 5, site_id: null, distance_m: 0, selfie_path: t, voided_at: null, void_reason: null, work_start_time: null, late_seconds: null, selfie_deleted_at: null, ...extra,
  })
  it('suggests in, then out, ignoring rejected and voided rows', () => {
    expect(nextKind([])).toBe('in')
    expect(nextKind([log('in', '2026-12-10T01:00:00Z')])).toBe('out')
    expect(nextKind([log('in', '2026-12-10T01:00:00Z', { status: 'rejected', reject_reason: 'outside_area' })])).toBe('in')
    expect(nextKind([log('in', '2026-12-10T01:00:00Z', { voided_at: 'x', void_reason: 'y' })])).toBe('in')
  })
  it('summarises first in and last out', () => {
    const s = summarize([
      log('out', '2026-12-10T10:00:00Z'),
      log('in', '2026-12-10T01:00:00Z'),
      log('in', '2026-12-10T02:00:00Z'),
      log('out', '2026-12-10T11:00:00Z', { status: 'rejected', reject_reason: 'outside_area' }),
    ])
    expect(s).toEqual({ firstIn: '2026-12-10T01:00:00Z', firstInLateSeconds: null, lastOut: '2026-12-10T10:00:00Z', rejected: 1, voided: 0 })
  })
})

describe('lateText', () => {
  it('is on time at 0 seconds and late from 1 second', () => {
    expect(lateText(0)).toBe('ตรงเวลา')
    expect(lateText(1)).toBe('สาย 1 วินาที')
    expect(lateText(3723)).toBe('สาย 1 ชม. 2 นาที 3 วินาที')
    expect(lateText(null)).toBe('')
  })
})
