// Check the front's proof of work, its contacts and its book of orders, apart from the network.
//
// 1. Check that a solution passes once, and that a spent, forged, wrong, expired or foreign one
//    is refused with its reason.
// 2. Check that a contact names an email whatever its case, depends on the key, and holds no
//    part of the email.
// 3. Check that the book counts a buyer's seats held and bought by device and by contact, the
//    larger of the two, leaving out a released order.
// 4. Check that the book's expired orders are the held ones with seats past their time.
// 5. Check that an order's claim and a ticket's code depend on the key, that a ticket of a paid
//    order checks good with its seat, and that a forged, altered, unpaid or released one is
//    refused with its reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Issue, Solve, Spent } from './pow'
import { Claim, Contact, OrderBook, ReadTicket, TicketCode } from './orders'
import { HeldRecord, HoldRecord, OrderRecord, type Action } from '../src/tixmsg'

const KEY = 'k'.repeat(40)

test('1. a solution passes once; a spent, forged, wrong, expired or foreign one is refused', () => {
  const now = 1_000_000
  const c = Issue(KEY, now, 500)
  const n = Solve(c)
  assert.ok(n >= 0)
  const spent = new Spent()
  assert.equal(spent.check(KEY, { ...c, number: n }, now), '')
  assert.equal(spent.check(KEY, { ...c, number: n }, now), 'the proof of work was spent')
  const c2 = Issue(KEY, now, 500)
  const n2 = Solve(c2)
  assert.equal(spent.check(KEY, { ...c2, challenge: c.challenge, number: n2 }, now), 'the proof of work is not ours')
  assert.equal(spent.check(KEY, { ...c2, number: (n2 + 1) % 500 }, now), 'the proof of work is wrong')
  assert.equal(spent.check(KEY, { ...c2, number: n2 }, now + 6 * 60 * 1000), 'the proof of work expired')
  assert.equal(spent.check('x'.repeat(40), { ...c2, number: n2 }, now), 'the proof of work is not ours')
  assert.equal(spent.check(KEY, undefined, now), 'no proof of work')
  assert.equal(spent.check(KEY, { ...c2, number: n2 }, now), '')
})

test('2. a contact names an email whatever its case, depends on the key, and holds no part of it', () => {
  const a = Contact(KEY, 'Ann.Lee@Example.com')
  assert.equal(a, Contact(KEY, ' ann.lee@example.com '))
  assert.notEqual(a, Contact('x'.repeat(40), 'ann.lee@example.com'))
  assert.match(a, /^[0-9a-f]{24}$/)
  assert.ok(!a.includes('ann') && !a.includes('example'))
})

// A hold of ORDER for SEAT by DEVICE and CONTACT, the box office's answer, and a settle's answer.
const hold = (order: string, seat: number, device: string, contact: string, expires = 100) =>
  HoldRecord({ nonce: BigInt(seat), order, event: 'nova', seat, category: '', account: device, contact, expires })
const held = (order: string, seat: number, device: string, expires = 100) =>
  HeldRecord({ nonce: BigInt(seat), order, event: 'nova', want: seat, seat, ok: true, reason: 'ok', category: 'vip', price: 10, account: device, expires })
const settled = (order: string, action: Action, seats: number[]) =>
  OrderRecord({ nonce: 99n, order, event: 'nova', action, ok: true, reason: 'ok', seats, why: action === 'confirm' ? 'paid' : 'expired' })

// Ann's phone holds 2 in o1, which she pays; her laptop holds 3 in o2 under the same email; a
// robot's order o3 under another email is released.
function Book(): OrderBook {
  const book = new OrderBook()
  for (const [order, seats, device, contact] of [['o1', [1, 2], 'phone', 'ann'], ['o2', [3, 4, 5], 'laptop', 'ann'], ['o3', [6], 'phone', 'bot']] as const) {
    const expires = order === 'o2' ? 50 : 100 // a hold and its answer carry one time, the front's
    for (const s of seats) {
      book.request(hold(order, s, device, contact, expires))
      book.reply(held(order, s, device, expires))
    }
  }
  book.reply(settled('o1', 'confirm', [1, 2]))
  book.reply(settled('o3', 'release', [6]))
  return book
}

test('3. the book counts a buyer by device and by contact, the larger, leaving out a release', () => {
  const book = Book()
  assert.equal(book.have('nova', 'phone', 'ann'), 5) // ann: 2 bought + 3 held; the phone alone: 2
  assert.equal(book.have('nova', 'phone', 'bot'), 2) // the phone's released o3 counts nothing
  assert.equal(book.have('nova', 'laptop', ''), 3)
  assert.equal(book.have('other', 'phone', 'ann'), 0)
  assert.deepEqual([...book.orders.values()].map((o) => [o.id, o.state, o.seats.length, o.contact]), [
    ['o1', 'confirmed', 2, 'ann'], ['o2', 'held', 3, 'ann'], ['o3', 'released', 1, 'bot'],
  ])
})

test('4. the expired orders are the held ones with seats past their time', () => {
  const book = Book()
  assert.deepEqual(book.expired(49).map((o) => o.id), [])
  assert.deepEqual(book.expired(50).map((o) => o.id), ['o2'])
  book.request(hold('o4', 9, 'tab', 'zed', 10)) // held nothing: the box office refused it
  assert.deepEqual(book.expired(1000).map((o) => o.id), ['o2'])
})

test('5. a ticket of a paid order checks good; a forged, altered, unpaid or released one does not', () => {
  const [paid, open, gone] = ['o00000000000000a1', 'o00000000000000b2', 'o00000000000000c3']
  const book = new OrderBook()
  for (const [order, seat] of [[paid, 7], [paid, 8], [open, 9], [gone, 10]] as const) {
    book.request(hold(order, seat, 'phone', 'ann', 100))
    book.reply(held(order, seat, 'phone', 100))
  }
  book.reply(settled(paid, 'confirm', [7, 8]))
  book.reply(settled(gone, 'release', [10]))
  assert.match(Claim(KEY, paid), /^[0-9a-f]{32}$/)
  assert.notEqual(Claim(KEY, paid), Claim('j'.repeat(40), paid))
  assert.notEqual(Claim(KEY, paid), Claim(KEY, open))
  const code = TicketCode(KEY, { event: 'nova', seat: 7, order: paid })
  assert.equal(code.split('.').length, 4)
  assert.deepEqual(ReadTicket(KEY, code), { event: 'nova', seat: 7, order: paid })
  assert.deepEqual(book.check(KEY, code), { ok: true, event: 'nova', seat: 7, order: paid, category: 'vip', price: 10 })
  const why = (c: string) => (book.check(KEY, c) as { why: string }).why
  assert.equal(why(TicketCode('j'.repeat(40), { event: 'nova', seat: 7, order: paid })), 'not a ticket of this box office')
  assert.equal(why(code.replace('nova.7.', 'nova.8.')), 'not a ticket of this box office')
  assert.equal(why(`${code} `), 'not a ticket of this box office')
  assert.equal(why(TicketCode(KEY, { event: 'nova', seat: 9, order: paid })), 'no such ticket')
  assert.equal(why(TicketCode(KEY, { event: 'gaga', seat: 7, order: paid })), 'no such ticket')
  assert.equal(why(TicketCode(KEY, { event: 'nova', seat: 9, order: open })), 'the order is not paid')
  assert.equal(why(TicketCode(KEY, { event: 'nova', seat: 10, order: gone })), 'the order was released (expired)')
})
