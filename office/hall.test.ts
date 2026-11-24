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

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as ams from '../vendor/x2sdk/gen/ams_gen'
import { BoxOffice, Count, Replay, ReplyRecord, ReqRecord, ResetRecord, TypeOf } from './hall'

type Input = { stream: 'req' | 'ctl'; rec: Uint8Array }
const req = (nonce: number, seat: number, client: string): Input => ({ stream: 'req', rec: ReqRecord(BigInt(nonce), seat, client) })
const reset = (nonce: number): Input => ({ stream: 'ctl', rec: ResetRecord(BigInt(nonce), 'ops') })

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
    if (TypeOf(p) === ams.ams_Msgtype.SampTixResetMsg) {
      return 'RESET'
    }
    const m = ams.SampTixReplyMsg_Decode(new DataView(p.buffer, p.byteOffset, p.byteLength), 0)
    return `${m.client} want:${m.want} seat:${m.seat} ok:${m.ok ? 'Y' : 'N'}`
  })
}

// The count of seats some reply sold twice since the last reset, as the page counts it.
function SoldTwice(out: Uint8Array[]): number {
  let owner = new Set<number>()
  let ret = 0
  for (const p of out) {
    if (TypeOf(p) === ams.ams_Msgtype.SampTixResetMsg) {
      owner = new Set()
    } else {
      const m = ams.SampTixReplyMsg_Decode(new DataView(p.buffer, p.byteOffset, p.byteLength), 0)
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
  const out = Run(office, [req(1, 0, 'a'), { stream: 'req', rec: ResetRecord(7n, 'fan') }, req(2, 0, 'b')])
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
  const forged = [...sale, ReplyRecord(99n, 2, 2, 'x'), ReplyRecord(100n, 0, 0, 'y')]
  assert.deepEqual(Count(forged), { nsold: 2, ntwice: 1, nrefused: 1, nreset: 2 })
})
