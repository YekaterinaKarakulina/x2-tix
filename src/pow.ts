// The browser's half of the front's proof of work (front/pow.ts): fetch a challenge and find the
// number whose SHA-256 with the challenge's salt is the challenge, MAX / 2 hashes on average, a
// fraction of a second.  The hashes run in batches, so the page stays responsive meanwhile.

export interface Challenge {
  salt: string
  challenge: string
  max: number
  signature: string
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')

// The solution of challenge C: C with the number found.  Throws when no number below C's max fits.
export async function Solve(c: Challenge): Promise<Challenge & { number: number }> {
  const enc = new TextEncoder()
  const BATCH = 500
  for (let n = 0; n < c.max; n += BATCH) {
    const hashes = await Promise.all(Array.from({ length: Math.min(BATCH, c.max - n) }, (_, i) =>
      crypto.subtle.digest('SHA-256', enc.encode(`${c.salt}${n + i}`))))
    const i = hashes.findIndex((h) => hex(h) === c.challenge)
    if (i >= 0) return { ...c, number: n + i }
  }
  throw new Error('the proof of work found no number')
}
