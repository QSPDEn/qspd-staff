// Synthetic face templates for tests and the simulator. NOT derived from any real face.
// A deterministic random unit vector stands for one person; samples add noise around it.

export const DIMS = 1024

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    // xorshift32 -> uniform (0,1)
    s ^= s << 13; s >>>= 0
    s ^= s >>> 17
    s ^= s << 5; s >>>= 0
    return (s + 0.5) / 4294967296
  }
}

function gaussian(r: () => number) {
  return Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r())
}

export function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0))
  return v.map((x) => x / n)
}

export function cosine(a: number[], b: number[]): number {
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / Math.sqrt(na * nb)
}

function randomUnit(seed: number) {
  const r = rng(seed * 7919 + 17)
  return normalize(Array.from({ length: DIMS }, () => gaussian(r)))
}

export type SyntheticFace = {
  base: number[]
  /** A noisy sample; `noise` 0.35 gives about 0.94 similarity to the base. */
  sample: (noise: number, seed: number) => number[]
  /** Halfway between this face and another (for "two people look alike" cases). */
  mix: (other: SyntheticFace) => number[]
}

export function syntheticFace(seed: number, opts?: { like?: SyntheticFace; similarity?: number }): SyntheticFace {
  let base = randomUnit(seed)
  if (opts?.like) {
    // base = s*like + sqrt(1-s^2)*orthogonal noise  ->  cosine(base, like) ~= s
    const s = opts.similarity ?? 0.8
    const like = opts.like.base
    const d = base.reduce((a, x, i) => a + x * like[i], 0)
    const ortho = normalize(base.map((x, i) => x - d * like[i]))
    base = normalize(like.map((x, i) => s * x + Math.sqrt(1 - s * s) * ortho[i]))
  }
  const face: SyntheticFace = {
    base,
    sample(noise, sampleSeed) {
      const r = rng(seed * 104729 + sampleSeed)
      const n = normalize(Array.from({ length: DIMS }, () => gaussian(r)))
      return normalize(base.map((x, i) => x + noise * n[i]))
    },
    mix(other) {
      return normalize(base.map((x, i) => x + other.base[i]))
    },
  }
  return face
}
