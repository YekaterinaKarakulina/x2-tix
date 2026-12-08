// The front's proof of work: a buyer's browser spends a moment of computing on each hold, which
// a person does not notice and a robot that sends thousands of holds pays for.
//
// The front issues a challenge: a salt, which carries its expiry, a number limit MAX, and the
// SHA-256 of the salt followed by a secret number below MAX, signed with the front's key.  The
// browser (src/pow.ts) tries the numbers from 0 until the hash of the salt and the number is the
// challenge: MAX / 2 hashes on average.  The front accepts a solution once: it checks the
// signature, the expiry, the hash, and that no hold spent the salt before.  Nothing about the
// challenge lives in the front until it is spent, so a restart loses only the spent salts of
// the last minutes, whose challenges expire soon after.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const POW_MAX = 60000 // about 30000 hashes a solution: a fraction of a second in a browser
const TTL_MS = 5 * 60 * 1000

export interface Challenge {
  salt: string // <random hex>.<expiry in ms>
  challenge: string // hex SHA-256 of salt + number
  max: number
  signature: string // hex HMAC-SHA256 of the three above, by the front's key
}

export interface Solution extends Challenge {
  number: number
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const sign = (key: string, c: Omit<Challenge, 'signature'>) => createHmac('sha256', key).update(`${c.salt}:${c.challenge}:${c.max}`).digest('hex')

// A challenge signed with KEY, which expires TTL_MS after NOW.
export function Issue(key: string, now = Date.now(), max = POW_MAX): Challenge {
  const salt = `${randomBytes(12).toString('hex')}.${now + TTL_MS}`
  const challenge = sha(`${salt}${Math.floor(Math.random() * max)}`)
  return { salt, challenge, max, signature: sign(key, { salt, challenge, max }) }
}

// The solver, for tests and robots alike: the number whose hash with C's salt is C's challenge.
export function Solve(c: Challenge): number {
  for (let n = 0; n < c.max; n++) if (sha(`${c.salt}${n}`) === c.challenge) return n
  return -1
}

// The spent salts, each until its expiry.
export class Spent {
  #salts = new Map<string, number>()

  // Whether S, a solution signed with KEY, holds at NOW and was not spent; it is spent by this.
  // Returns '' when it holds, else why not.
  check(key: string, s: Partial<Solution> | undefined, now = Date.now()): string {
    if (!s || typeof s.salt !== 'string' || typeof s.challenge !== 'string' || typeof s.signature !== 'string' ||
        !Number.isInteger(s.max) || !Number.isInteger(s.number)) return 'no proof of work'
    const want = Buffer.from(sign(key, { salt: s.salt, challenge: s.challenge, max: s.max! }), 'hex')
    const got = Buffer.from(s.signature, 'hex')
    if (got.length !== want.length || !timingSafeEqual(got, want)) return 'the proof of work is not ours'
    const expires = Number(s.salt.split('.')[1])
    if (!(expires > now)) return 'the proof of work expired'
    if (!(s.number! >= 0 && s.number! < s.max!) || sha(`${s.salt}${s.number}`) !== s.challenge) return 'the proof of work is wrong'
    for (const [salt, exp] of this.#salts) if (exp <= now) this.#salts.delete(salt)
    if (this.#salts.has(s.salt)) return 'the proof of work was spent'
    this.#salts.set(s.salt, expires)
    return ''
  }
}
