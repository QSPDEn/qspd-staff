import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/supabase', () => ({ supabase: {}, SELFIE_BUCKET: 'staff-selfies' }))
const { ATTEMPTS, compressToLimit, MAX_SELFIE_BYTES } = await import('../../src/lib/selfie')

const blobOf = (bytes: number) => new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' })

describe('compressToLimit (120 KB)', () => {
  it('keeps the first encoding that fits', async () => {
    const encode = vi.fn(async () => blobOf(80 * 1024))
    expect((await compressToLimit(encode)).size).toBe(80 * 1024)
    expect(encode).toHaveBeenCalledTimes(1)
    expect(encode).toHaveBeenCalledWith(720, 0.8)
  })

  it('steps down size and quality until it fits, exactly 120 KB allowed', async () => {
    const sizes = [300, 200, 150, MAX_SELFIE_BYTES / 1024]
    const encode = vi.fn(async () => blobOf((sizes.shift() ?? 999) * 1024))
    const out = await compressToLimit(encode)
    expect(out.size).toBe(MAX_SELFIE_BYTES)
    expect(encode).toHaveBeenCalledTimes(4)
  })

  it('fails with a Thai message when no attempt fits', async () => {
    const encode = vi.fn(async () => blobOf(MAX_SELFIE_BYTES + 1))
    await expect(compressToLimit(encode)).rejects.toThrow(/120 KB/)
    expect(encode).toHaveBeenCalledTimes(ATTEMPTS.length)
  })
})
