// Check the box office's decisions and its recovery from the reply stream over the orders of
// events a crash and a restart can produce.
//
// 1. Check that requests sell the best free seat and a named free seat, and refuse a taken one.
// 2. Check that a reset on the control stream frees every seat and is echoed.
// 3. Check that a reset a buyer writes to the request stream writes nothing.
// 4. Check that a sold-out hall refuses the best free seat.
// 5. Check that a restart after every reply was written writes nothing for the old inputs.
// 6. Check that a crash after each prefix of the replies, with resets among the inputs,
//    resumes with the same replies, and no seat sells twice.
// 7. Check that a restart reading the control stream before the request stream keeps the hall.
// 8. Check that a request stream that disagrees with the replies stops the start.
// 9. Check that the count takes the sale since the last reset, and counts a seat sold twice.
// 10. Check that each message encodes to the bytes x2sdk 0.2.1 wrote for it, and decodes back.
// 11. Check that a crash is echoed once and frees no seat, and that a restart after each prefix
//     of the replies passes over the crash it echoed and writes the same replies.
// 12. Check that no file of the app but src/x2.ts imports vendor/x2sdk.

import { test } from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { BoxOffice, Count, Replay } from './hall'
import { CrashOf, CrashRecord, ReplyOf, ReplyRecord, ReqOf, ReqRecord, ResetOf, ResetRecord } from '../src/tixmsg'

type Input = { stream: 'req' | 'ctl'; rec: Uint8Array }
const req = (nonce: number, seat: number, client: string): Input => ({ stream: 'req', rec: ReqRecord({ nonce: BigInt(nonce), seat, client }) })
const reset = (nonce: number): Input => ({ stream: 'ctl', rec: ResetRecord({ nonce: BigInt(nonce), client: 'ops' }) })

// Feed INPUTS to OFFICE in order and return the records it writes.
function Run(office: BoxOffice, inputs: Input[]): Uint8Array[] {
  const ret: Uint8Array[] = []
  for (const i of inputs) {
    const out = i.stream === 'req' ? office.request(i.rec) : office.control(i.rec)
    if (out) {
      ret.push(out)
    }
  }
  return ret
}

// The replies as text: seat:N ok:Y/N for each reply, RESET for each echo.
function Text(out: Uint8Array[]): string[] {
  return out.map((p) => {
    const m = ReplyOf(p)
    if (!m) {
      return ResetOf(p) ? 'RESET' : CrashOf(p) ? 'CRASH' : 'OTHER'
    }
    return `${m.client} want:${m.want} seat:${m.seat} ok:${m.ok ? 'Y' : 'N'}`
  })
}

// The count of seats some reply sold twice since the last reset, as the page counts it.
function SoldTwice(out: Uint8Array[]): number {
  let owner = new Set<number>()
  let ret = 0
  for (const p of out) {
    const m = ReplyOf(p)
    if (ResetOf(p)) {
      owner = new Set()
    } else if (m) {
      if (m.ok && owner.has(m.seat)) ret++
      if (m.ok) owner.add(m.seat)
    }
  }
  return ret
}

const fresh = (nseat = 10) => new BoxOffice(Replay([], nseat))

test('1. requests sell the best free seat and a named free seat, and refuse a taken one', () => {
  const out = Run(fresh(), [req(1, 0, 'a'), req(2, 1, 'b'), req(3, 5, 'c'), req(4, 0, 'd'), req(5, 11, 'e')])
  assert.deepEqual(Text(out), [
    'a want:0 seat:1 ok:Y',
    'b want:1 seat:0 ok:N',
    'c want:5 seat:5 ok:Y',
    'd want:0 seat:2 ok:Y',
    'e want:11 seat:0 ok:N',
  ])
})

test('2. a reset on the control stream frees every seat and is echoed', () => {
  const office = fresh()
  const out = Run(office, [req(1, 0, 'a'), req(2, 0, 'b'), reset(9), req(3, 0, 'c')])
  assert.deepEqual(Text(out), ['a want:0 seat:1 ok:Y', 'b want:0 seat:2 ok:Y', 'RESET', 'c want:0 seat:1 ok:Y'])
  assert.equal(office.hall.nsold, 1)
})

test('3. a reset a buyer writes to the request stream writes nothing', () => {
  const office = fresh()
  const out = Run(office, [req(1, 0, 'a'), { stream: 'req', rec: ResetRecord({ nonce: 7n, client: 'fan' }) }, req(2, 0, 'b')])
  assert.deepEqual(Text(out), ['a want:0 seat:1 ok:Y', 'b want:0 seat:2 ok:Y'])
})

test('4. a sold-out hall refuses the best free seat', () => {
  const out = Run(fresh(2), [req(1, 0, 'a'), req(2, 0, 'b'), req(3, 0, 'c')])
  assert.deepEqual(Text(out), ['a want:0 seat:1 ok:Y', 'b want:0 seat:2 ok:Y', 'c want:0 seat:0 ok:N'])
})

// A sale with two resets, clashes and a sold-out stretch, in one recorded order.
const SALE: Input[] = [
  req(1, 0, 'a'), req(2, 3, 'b'), req(3, 3, 'c'), reset(10), req(4, 0, 'd'), req(5, 0, 'e'),
  req(6, 1, 'f'), req(7, 0, 'g'), req(8, 0, 'h'), req(9, 0, 'i'), reset(11), req(10, 2, 'j'), req(11, 0, 'k'),
]

test('5. a restart after every reply was written writes nothing for the old inputs', () => {
  const first = Run(fresh(4), SALE)
  const office = new BoxOffice(Replay(first, 4))
  assert.deepEqual(Run(office, SALE), [])
  assert.ok(office.caughtUp)
  assert.deepEqual(Text(Run(office, [req(12, 0, 'l')])), ['l want:0 seat:3 ok:Y'])
})

test('6. a crash after each prefix of the replies resumes with the same replies, none sold twice', () => {
  const whole = Run(fresh(4), SALE)
  for (let k = 0; k <= whole.length; k++) {
    const written = whole.slice(0, k)
    const resumed = Run(new BoxOffice(Replay(written, 4)), SALE)
    const all = [...written, ...resumed]
    assert.deepEqual(Text(all), Text(whole), `crash after ${k} replies`)
    assert.equal(SoldTwice(all), 0, `crash after ${k} replies`)
  }
})

test('7. a restart reading the control stream before the request stream keeps the hall', () => {
  const first = Run(fresh(4), SALE)
  const office = new BoxOffice(Replay(first, 4))
  const ctlFirst = [...SALE.filter((i) => i.stream === 'ctl'), ...SALE.filter((i) => i.stream === 'req')]
  assert.deepEqual(Run(office, ctlFirst), [])
  assert.equal(office.hall.nsold, new BoxOffice(Replay(first, 4)).hall.nsold)
})

test('8. a request stream that disagrees with the replies stops the start', () => {
  const first = Run(fresh(4), [req(1, 0, 'a')])
  const office = new BoxOffice(Replay(first, 4))
  assert.throws(() => office.request(req(1, 0, 'zz').rec), /reply 0 answers nonce:1 want:0 client:a/)
})

test('9. the count takes the sale since the last reset, and counts a seat sold twice', () => {
  const sale = Run(fresh(4), SALE)
  assert.deepEqual(Count(sale), { nsold: 2, ntwice: 0, nrefused: 0, nreset: 2 })
  const forged = [...sale, ReplyRecord({ nonce: 99n, want: 2, seat: 2, ok: true, client: 'x' }), ReplyRecord({ nonce: 100n, want: 0, seat: 0, ok: false, client: 'y' })]
  assert.deepEqual(Count(forged), { nsold: 2, ntwice: 1, nrefused: 1, nreset: 2 })
})

// The bytes x2sdk 0.2.1's ams.SampTix*_Encode wrote for these messages.
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
test('10. each message encodes to the bytes x2sdk 0.2.1 wrote for it, and decodes back', () => {
  const req = { nonce: 123456789012345n, seat: 7, client: 'fan-ab3d\u00e9' }
  const reply = { nonce: 123456789012345n, want: 0, seat: 214, ok: true, client: 'fan-ab3d\u00e9' }
  const reset = { nonce: 1795506687792n, client: 'ops' }
  assert.equal(hex(ReqRecord(req)), 'f90700001e00000079df0d86487000000700000066616e2d61623364c3a9')
  assert.equal(hex(ReplyRecord(reply)), 'fa0700002300000079df0d864870000000000000d60000000166616e2d61623364c3a9')
  assert.equal(hex(ResetRecord(reset)), 'fc0700001300000030cf890ca20100006f7073')
  assert.deepEqual(ReqOf(ReqRecord(req)), req)
  assert.deepEqual(ReplyOf(ReplyRecord(reply)), reply)
  assert.deepEqual(ResetOf(ResetRecord(reset)), reset)
  assert.equal(ReplyOf(ReqRecord(req)), null)
  assert.equal(ReqOf(new Uint8Array([0xf9, 0x07, 0, 0])), null)
})

test('11. a crash is echoed once, frees no seat, and a restart passes over it', () => {
  const crash = (nonce: number): Input => ({ stream: 'ctl', rec: CrashRecord({ nonce: BigInt(nonce), client: 'ops' }) })
  const inputs = [reset(1), req(1, 0, 'a'), req(2, 0, 'b'), crash(2), req(3, 0, 'c'), req(4, 2, 'd'), crash(3), req(5, 0, 'e')]
  const whole = Run(fresh(4), inputs)
  assert.deepEqual(Text(whole), [
    'RESET', 'a want:0 seat:1 ok:Y', 'b want:0 seat:2 ok:Y', 'CRASH',
    'c want:0 seat:3 ok:Y', 'd want:2 seat:0 ok:N', 'CRASH', 'e want:0 seat:4 ok:Y',
  ])
  for (let k = 0; k <= whole.length; k++) {
    const written = whole.slice(0, k)
    const resumed = Run(new BoxOffice(Replay(written, 4)), inputs)
    assert.deepEqual(Text([...written, ...resumed]), Text(whole), `restart after ${k} replies`)
  }
})

test('12. no file of the app but src/x2.ts imports vendor/x2sdk', () => {
  const offenders: string[] = []
  for (const dir of ['src', 'office']) {
    for (const f of readdirSync(dir)) {
      if (/\.ts$/.test(f) && `${dir}/${f}` !== 'src/x2.ts' && /from ['"][^'"]*vendor\/x2sdk/.test(readFileSync(`${dir}/${f}`, 'utf-8'))) {
        offenders.push(`${dir}/${f}`)
      }
    }
  }
  assert.deepEqual(offenders, [])
})
