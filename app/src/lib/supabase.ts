import { createClient } from '@supabase/supabase-js'

const rawUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined
// A path such as "/sb" (test-only iPhone preview) means "this site's own origin + path".
const url = rawUrl?.startsWith('/') ? `${window.location.origin}${rawUrl}` : rawUrl
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

export const configMissing = !url || !key

// Only the public (anon / publishable) key belongs here. Never the service_role / secret key.
export const supabase = createClient(url ?? 'http://localhost', key ?? 'missing', {
  db: { schema: 'staff' },
  auth: { persistSession: true, autoRefreshToken: true },
})

export const LOGIN_DOMAIN = (import.meta.env.VITE_LOGIN_EMAIL_DOMAIN as string | undefined) || 'staff.qspd.local'
export const SELFIE_BUCKET = 'staff-selfies'
