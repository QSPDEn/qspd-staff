// Deletes selfies past the retention period (staff.settings.selfie_retention_days) through the
// Storage API, so the real files are removed, then records the result with staff.record_selfie_purge
// (attendance rows are kept and marked "รูปหมดอายุการจัดเก็บ").
// Called once a day by Supabase Cron (staff.invoke_selfie_purge) with the header x-purge-secret.
// Uses the service role key that Supabase injects into Edge Functions; the key never reaches the app.
// No npm imports: plain fetch to the REST and Storage APIs.

const BUCKET = 'staff-selfies'
const MAX_ROUNDS = 20
const BATCH = 500
const REMOVE_CHUNK = 100

type PurgeRun = { id: string; due_count: number; deleted_count: number; not_deleted: number; error: string | null }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function safeEqual(a: string, b: string) {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('PURGE_CRON_SECRET') ?? ''
  if (secret.length < 32) return json({ error: 'PURGE_CRON_SECRET is not set (min 32 characters)' }, 500)
  if (!safeEqual(req.headers.get('x-purge-secret') ?? '', secret)) return json({ error: 'unauthorized' }, 401)
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)

  const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/$/, '')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!base || !key) return json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing' }, 500)
  const auth: Record<string, string> = { apikey: key }
  if (key.startsWith('eyJ')) auth.Authorization = `Bearer ${key}`

  async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'Content-Profile': 'staff', 'Accept-Profile': 'staff' },
      body: JSON.stringify(args),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${fn}: HTTP ${res.status} ${text.slice(0, 300)}`)
    return JSON.parse(text) as T
  }

  async function remove(paths: string[]): Promise<string | null> {
    const res = await fetch(`${base}/storage/v1/object/${BUCKET}`, {
      method: 'DELETE',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: paths }),
    })
    return res.ok ? null : `storage delete HTTP ${res.status} ${(await res.text()).slice(0, 300)}`
  }

  const record = (paths: string[], error: string | null) =>
    rpc<PurgeRun>('record_selfie_purge', { p_paths: paths, p_trigger: 'cron', p_error: error })

  const runs: PurgeRun[] = []
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let paths: string[]
      try {
        paths = (await rpc<{ path: string }[]>('selfies_due', { p_limit: BATCH })).map((d) => d.path)
      } catch (e) {
        runs.push(await record([], `listing due selfies failed: ${(e as Error).message}`))
        return json({ ok: false, runs }, 500)
      }
      // A day with nothing to delete still records one run, so HR can see the job ran.
      if (paths.length === 0 && round > 0) break

      const errors: string[] = []
      for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
        const err = await remove(paths.slice(i, i + REMOVE_CHUNK))
        if (err) errors.push(err)
      }
      const run = await record(paths, errors.length ? errors.join('; ') : null)
      runs.push(run)
      if (paths.length === 0 || run.not_deleted > 0) break
    }
  } catch (e) {
    return json({ ok: false, error: (e as Error).message, runs }, 500)
  }
  return json({ ok: runs.every((r) => !r.error), runs })
})
