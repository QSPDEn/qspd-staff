/** Staff without e-mail log in with their employee code; it maps to "<code>@<domain>". */
export const CODE_PATTERN = /^[A-Za-z0-9._-]+$/

export function loginEmail(input: string, domain: string): string {
  const v = input.trim().toLowerCase()
  if (v.includes('@')) return v
  return `${v}@${domain.toLowerCase()}`
}

export function codeEmail(code: string, domain: string): string | null {
  const c = code.trim()
  if (!CODE_PATTERN.test(c)) return null
  return `${c.toLowerCase()}@${domain.toLowerCase()}`
}
