export type LatLng = { lat: number; lng: number }
export type Position = LatLng & { accuracy: number; at: number }

/** Haversine distance in metres; same formula as staff.distance_m() in the database. */
export function distanceM(a: LatLng, b: LatLng): number {
  const R = 6371008.8
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

export type Site = {
  id: string
  name: string
  latitude: number
  longitude: number
  radius_m: number
  max_accuracy_m: number
  active: boolean
}

export type SiteCheck =
  | { ok: true; site: Site; distance: number }
  | { ok: false; reason: 'no_site' | 'low_accuracy' | 'outside_area'; site?: Site; distance?: number }

/** Client-side preview of the server check (the server decides; this only saves a wasted photo). */
export function checkSites(pos: Position, sites: Site[], onlySiteId: string | null): SiteCheck {
  const allowed = sites.filter((s) => s.active && (!onlySiteId || s.id === onlySiteId))
  if (allowed.length === 0) return { ok: false, reason: 'no_site' }
  const ranked = allowed
    .map((site) => ({ site, distance: distanceM(pos, { lat: site.latitude, lng: site.longitude }) }))
    .sort((a, b) => a.distance - b.distance)
  const { site, distance } = ranked[0]
  if (pos.accuracy > site.max_accuracy_m) return { ok: false, reason: 'low_accuracy', site, distance }
  if (distance > site.radius_m) return { ok: false, reason: 'outside_area', site, distance }
  return { ok: true, site, distance }
}

export function getPosition(timeoutMs = 20000): Promise<Position> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('เครื่องนี้ไม่รองรับการหาตำแหน่ง'))
      return
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp }),
      (err) => {
        const msg =
          err.code === err.PERMISSION_DENIED
            ? 'ไม่ได้รับอนุญาตให้ใช้ตำแหน่ง กรุณาอนุญาต Location ให้เว็บนี้ในการตั้งค่าเบราว์เซอร์'
            : err.code === err.TIMEOUT
              ? 'หาตำแหน่งไม่ทันเวลา ลองออกไปที่โล่งหรือเปิด GPS แล้วลองใหม่'
              : 'หาตำแหน่งไม่ได้ กรุณาเปิด GPS แล้วลองใหม่'
        reject(new Error(msg))
      },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    )
  })
}

export function mapsLink(lat: number, lng: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`
}
