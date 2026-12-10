import type { Session } from '@supabase/supabase-js'
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { supabase } from '../lib/supabase'
import type { Role } from '../lib/text'

export type Employee = {
  id: string
  employee_code: string
  full_name: string
  nickname: string | null
  email: string | null
  user_id: string | null
  role: Role
  department: string | null
  work_site_id: string | null
  active: boolean
  hired_on: string | null
  left_on: string | null
  can_payroll: boolean
}

type AuthState = {
  loading: boolean
  session: Session | null
  employee: Employee | null
  error: string | null
  signOut: () => Promise<void>
  reload: () => Promise<void>
}

const Ctx = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [employee, setEmployee] = useState<Employee | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const loadEmployee = useCallback(async (s: Session | null) => {
    setError(null)
    if (!s) {
      setEmployee(null)
      return
    }
    // Links this login to the employee row with the same e-mail on first sign-in, then returns it.
    const { data, error } = await supabase.rpc('link_my_account')
    if (error) setError(error.message)
    const row = data as Employee | null
    setEmployee(row && row.id && row.active ? row : null)
  }, [])

  useEffect(() => {
    let alive = true
    supabase.auth.getSession().then(async ({ data }) => {
      if (!alive) return
      setSession(data.session)
      await loadEmployee(data.session)
      if (alive) setLoading(false)
    })
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s)
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
        // Defer: supabase-js forbids awaiting other calls inside this callback.
        setTimeout(() => {
          setLoading(true)
          loadEmployee(s).finally(() => setLoading(false))
        }, 0)
      }
    })
    return () => {
      alive = false
      sub.subscription.unsubscribe()
    }
  }, [loadEmployee])

  const value: AuthState = {
    loading,
    session,
    employee,
    error,
    signOut: async () => {
      await supabase.auth.signOut()
    },
    reload: () => loadEmployee(session),
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useAuth(): AuthState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useAuth outside AuthProvider')
  return v
}

export const isHr = (e: Employee | null) => e?.role === 'hr' || e?.role === 'admin'
export const canSeeTeam = (e: Employee | null) => isHr(e) || e?.role === 'supervisor'
export const isPayroll = (e: Employee | null) => e?.role === 'admin' || !!e?.can_payroll
