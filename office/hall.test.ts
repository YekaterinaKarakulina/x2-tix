// Check the box office's decisions over events, prices and sale states, and its recovery from
// the reply stream over the orders of events a crash and a restart can produce.
//
// 1. Check that requests sell the best free seat, the best of a category and a named seat, at
//    the category's price, and refuse a taken seat, a seat not on sale and an unknown event.
// 2. Check that only an event on sale sells: draft, paused and closed refuse.
// 3. Check that a price change applies to later sales and leaves the sold seats' prices.
// 4. Check that a category sells out while another still sells.
// 5. Check that a crash after each prefix of the replies, with two events, state changes and
//    a price change among the inputs, resumes with the same replies, and no seat sells twice.
// 6. Check that a request stream that disagrees with the replies stops the start.
// 7. Check that the count takes one event's sale, and counts a seat sold twice.
// 8. Check that the stats give each category's capacity, seats sold and revenue.
// 9. Check that each message encodes to its fixed bytes, decodes back, and that a body of an
//    unknown version reads as no message.
// 10. Check that no file of the app but src/x2.ts imports vendor/x2sdk.
// 11. Check that each preset layout builds its seats in the layout's order, every seat at a
//     place of its own, and no two sections overlapping.
// 12. Check that an event of its own layout sells its best seat in the layout's order, refuses
//     a seat past its last, and that Problems refuses a rule naming a section it lacks.
// 13. Check that a layout holds from the first version out of draft, and that a crash after each
//     prefix of the replies of such a sale resumes with the same replies.
// 14. Check that LayoutProblems refuses a hall of too many seats and a name used twice.
// 15. Check that a held seat goes to no one else, a confirm sells it at its held price, a release
//     frees it, a second settle is refused as settled, an unknown order as no_such_order, and a
//     hold into a settled order as settled.
// 16. Check that a crash after each prefix of the replies of a sale by holds and settles resumes
//     with the same replies.
// 17. Check that the count takes the seats held, sold and refused, and counts a seat held twice.
// 18. Check that the hold and settle messages encode to fixed bytes and decode back.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { BoxOffice, Count, Replay } from './hall'
import { SEATS } from '../src/hall'
import { Build, LayoutProblems, PRESETS, Total, type Layout } from '../src/layout'
import { Problems } from '../src/model'
import type { Event, SaleState } from '../src/model'
import { BuyOf, BuyRecord, EventOf, EventRecord, HeldOf, HeldRecord, HoldOf, HoldRecord, OrderOf, OrderRecord, SettleOf, SettleRecord, SoldOf, SoldRecord, StatsOf, StatsRecord, type Action } from '../src/tixmsg'

type Input = { stream: 'catalog' | 'req'; rec: Uint8Array }

// The seat numbers of SECTION, row ROW, in order.
const seats = (section: string, row: number) => SEATS.filter((s) => s.section.name === section && s.row === row).map((s) => s.number)
const FLOOR1 = seats('Floor', 1)
const FLOOR3 = seats('Floor', 3)
const STAND_A1 = seats('A', 1)
const STAND_C1 = seats('C', 1)

// An event with VIP (floor rows 1-2, 100), Floor (the rest of the floor, 50) and Stands (A, B,
// G, H, 20); the back stands C to F are not on sale.
function Ev(id: string, state: SaleState, over: Partial<Event> = {}): Event {
  return {
    id, kind: 'concert', title: `Event ${id}`, date: '2026-12-31T20:00', venue: 'Arena', currency: 'EUR', state,
    categories: [
      { id: 'vip', name: 'VIP', price: 100, color: '#ffc83d' },
      { id: 'floor', name: 'Floor', price: 50, color: '#2fc9a8' },
      { id: 'stand', name: 'Stands', price: 20, color: '#5b6fd6' },
    ],
    rules: [
      { category: 'vip', section: 'Floor', rows: [1, 2] },
      { category: 'floor', section: 'Floor' },
      ...['A', 'B', 'G', 'H'].map((section) => ({ category: 'stand', section })),
    ],
    ...over,
  }
}
const cat = (ev: Event): Input => ({ stream: 'catalog', rec: EventRecord({ by: 'ops', at: 0, event: ev }) })
const buy = (nonce: number, event: string, seat: number, account: string, category = ''): Input =>
  ({ stream: 'req', rec: BuyRecord({ nonce: BigInt(nonce), event, seat, category, account }) })

// Feed INPUTS to OFFICE in order and return the records it writes.
function Run(office: BoxOffice, inputs: Input[]): Uint8Array[] {
  const ret: Uint8Array[] = []
  for (const i of inputs) {
    if (i.stream === 'catalog') {
      office.catalog(i.rec)
    } else {
      const out = office.request(i.rec)
      if (out) ret.push(out)
    }
  }
  return ret
}

// The replies as text.
const holdIn = (nonce: number, event: string, order: string, seat: number, account = 'dev', category = ''): Input =>
  ({ stream: 'req', rec: HoldRecord({ nonce: BigInt(nonce), order, event, seat, category, account, contact: '', expires: 1000 }) })
const settleIn = (nonce: number, event: string, order: string, action: Action, why = action === 'confirm' ? 'paid' : 'expired'): Input =>
  ({ stream: 'req', rec: SettleRecord({ nonce: BigInt(nonce), order, event, action, why }) })
// Holds and settles as text: hold <order> <seat> <category> <price> or why not; <action> <order> <seats> or why not.
const Text2 = (out: Uint8Array[]) => out.map((p) => {
  const h = HeldOf(p), o = OrderOf(p)
  if (h) return h.ok ? `hold ${h.order} ${h.seat} ${h.category} ${h.price}` : `hold ${h.order} ${h.reason}`
  if (o) return o.ok ? `${o.action} ${o.order} ${o.seats.join(',')}` : `${o.action} ${o.order} ${o.reason}`
  return Text([p])[0]
})
const Text = (out: Uint8Array[]) => out.map((p) => {
  const m = SoldOf(p)!
  return m.ok ? `${m.account} ${m.event}:${m.seat} ${m.category} ${m.price}` : `${m.account} ${m.event} ${m.reason}`
})

const fresh = () => new BoxOffice(Replay([]))

test('1. requests sell at the category price, and refuse a taken seat, one off sale, an unknown event', () => {
  const out = Run(fresh(), [
    cat(Ev('nova', 'on_sale')),
    buy(1, 'nova', 0, 'a'),
    buy(2, 'nova', 0, 'b', 'stand'),
    buy(3, 'nova', FLOOR3[4], 'c'),
    buy(4, 'nova', FLOOR3[4], 'd'),
    buy(5, 'nova', STAND_C1[0], 'e'),
    buy(6, 'gone', 0, 'f'),
  ])
  assert.deepEqual(Text(out), [
    `a nova:${FLOOR1[0]} vip 100`,
    `b nova:${STAND_A1[0]} stand 20`,
    `c nova:${FLOOR3[4]} floor 50`,
    'd nova taken',
    'e nova not_for_sale',
    'f gone no_such_event',
  ])
})

test('2. only an event on sale sells', () => {
  const out = Run(fresh(), [
    cat(Ev('nova', 'draft')), buy(1, 'nova', 0, 'a'),
    cat(Ev('nova', 'on_sale')), buy(2, 'nova', 0, 'b'),
    cat(Ev('nova', 'paused')), buy(3, 'nova', 0, 'c'),
    cat(Ev('nova', 'on_sale')), buy(4, 'nova', 0, 'd'),
    cat(Ev('nova', 'closed')), buy(5, 'nova', 0, 'e'),
  ])
  assert.deepEqual(Text(out), [
    'a nova not_on_sale', `b nova:${FLOOR1[0]} vip 100`, 'c nova not_on_sale', `d nova:${FLOOR1[1]} vip 100`, 'e nova not_on_sale',
  ])
})

test('3. a price change applies to later sales and leaves the sold seats', () => {
  const office = fresh()
  const dear = Ev('nova', 'on_sale', {})
  dear.categories[0] = { ...dear.categories[0], price: 150 }
  const out = Run(office, [cat(Ev('nova', 'on_sale')), buy(1, 'nova', 0, 'a'), cat(dear), buy(2, 'nova', 0, 'b')])
  assert.deepEqual(Text(out), [`a nova:${FLOOR1[0]} vip 100`, `b nova:${FLOOR1[1]} vip 150`])
  assert.equal(office.sales.get('nova')!.revenue, 250)
})

test('4. a category sells out while another still sells', () => {
  const small = Ev('tiny', 'on_sale', { rules: [{ category: 'vip', section: 'Floor', rows: [1, 1] }, { category: 'stand', section: 'A', rows: [1, 1] }] })
  const inputs = [cat(small), ...Array.from({ length: 20 }, (_, i) => buy(i + 1, 'tiny', 0, `r${i}`, 'vip')), buy(99, 'tiny', 0, 'x', 'vip'), buy(100, 'tiny', 0, 'y', 'stand')]
  const t = Text(Run(fresh(), inputs))
  assert.equal(t.filter((l) => l.endsWith('vip 100')).length, 20)
  assert.deepEqual(t.slice(-2), ['x tiny sold_out', `y tiny:${STAND_A1[0]} stand 20`])
})

// Two events, sold side by side, with state changes and a price change among the requests.
const dearer = Ev('match', 'on_sale')
dearer.categories[2] = { ...dearer.categories[2], price: 30 }
const SALE: Input[] = [
  cat(Ev('nova', 'draft')), cat(Ev('match', 'on_sale')),
  buy(1, 'nova', 0, 'a'), buy(2, 'match', 0, 'b', 'stand'),
  cat(Ev('nova', 'on_sale')),
  buy(3, 'nova', 0, 'c'), buy(4, 'nova', FLOOR1[0], 'd'), buy(5, 'match', STAND_A1[0], 'e'),
  cat(dearer),
  buy(6, 'match', 0, 'f', 'stand'), buy(7, 'nova', FLOOR3[0], 'g'),
  cat(Ev('nova', 'paused')),
  buy(8, 'nova', 0, 'h'), buy(9, 'match', 0, 'i'),
  cat(Ev('nova', 'on_sale')),
  buy(10, 'nova', 0, 'j'), buy(11, 'match', FLOOR1[0], 'k'),
]

test('5. a crash after each prefix of the replies resumes with the same replies, none sold twice', () => {
  const whole = Run(fresh(), SALE)
  assert.equal(whole.length, 11)
  for (let k = 0; k <= whole.length; k++) {
    const written = whole.slice(0, k)
    const resumed = Run(new BoxOffice(Replay(written)), SALE)
    const all = [...written, ...resumed]
    assert.deepEqual(Text(all), Text(whole), `crash after ${k} replies`)
    for (const ev of ['nova', 'match']) assert.equal(Count(all, ev).ntwice, 0, `crash after ${k} replies, ${ev}`)
  }
})

test('6. a request stream that disagrees with the replies stops the start', () => {
  const first = Run(fresh(), [cat(Ev('nova', 'on_sale')), buy(1, 'nova', 0, 'a')])
  const office = new BoxOffice(Replay(first))
  assert.throws(() => office.request(buy(1, 'nova', 0, 'zz').rec), /reply 0 answers buy nonce:1 event:nova want:0 who:a/)
})

test('7. the count takes one event, and counts a seat sold twice', () => {
  const whole = Run(fresh(), SALE)
  assert.deepEqual(Count(whole, 'nova'), { nsold: 3, ntwice: 0, nheld: 0, nrefused: 3, revenue: 250 })
  const forged = [...whole, SoldRecord({ nonce: 99n, event: 'nova', want: 0, seat: FLOOR1[0], ok: true, reason: 'ok', category: 'vip', price: 100, account: 'x' })]
  assert.equal(Count(forged, 'nova').ntwice, 1)
})

test('8. the stats give each category its capacity, seats sold and revenue', () => {
  const office = fresh()
  Run(office, SALE)
  const nova = office.stats(1000, 500).find((s) => s.event === 'nova')!
  // the floor's 200 seats and the stands A, B, G and H, five rows of twenty each
  assert.equal(nova.cap, 600)
  assert.deepEqual(nova.categories, [
    { id: 'vip', cap: 40, sold: 2, revenue: 200 },
    { id: 'floor', cap: 160, sold: 1, revenue: 50 },
    { id: 'stand', cap: 400, sold: 0, revenue: 0 },
  ])
  assert.deepEqual([nova.sold, nova.revenue, nova.held, nova.refused, nova.state, nova.started], [3, 250, 0, 3, 'on_sale', 500])
})

test('9. each message encodes to its fixed bytes, decodes back, and an unknown version is no message', () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
  const buyMsg = { nonce: 123456789012345678n, event: 'nova', seat: 7, category: '', account: 'fan-é' }
  const sold = { nonce: 1n, event: 'nova', want: 0, seat: 21, ok: true, reason: 'ok' as const, category: 'vip', price: 100, account: 'a' }
  assert.equal(hex(BuyRecord(buyMsg)), 'ff070000650000007b2276223a312c226e6f6e6365223a22313233343536373839303132333435363738222c226576656e74223a226e6f7661222c2273656174223a372c2263617465676f7279223a22222c226163636f756e74223a2266616e2dc3a9227d')
  assert.equal(hex(SoldRecord(sold)), '00080000800000007b2276223a312c226e6f6e6365223a2231222c226576656e74223a226e6f7661222c2277616e74223a302c2273656174223a32312c226f6b223a747275652c22726561736f6e223a226f6b222c2263617465676f7279223a22766970222c227072696365223a3130302c226163636f756e74223a2261227d')
  assert.deepEqual(BuyOf(BuyRecord(buyMsg)), buyMsg)
  assert.deepEqual(SoldOf(SoldRecord(sold)), sold)
  const ev = Ev('nova', 'on_sale')
  assert.deepEqual(EventOf(EventRecord({ by: 'ops', at: 5, event: ev })), { by: 'ops', at: 5, event: ev })
  const stats = { at: 1, event: 'nova', state: 'on_sale', cap: 2, sold: 1, revenue: 9, held: 1, refused: 0, requests: 1, started: 0, categories: [{ id: 'vip', cap: 2, sold: 1, revenue: 9 }] }
  assert.deepEqual(StatsOf(StatsRecord(stats)), stats)
  const later = BuyRecord(buyMsg)
  later.set(new TextEncoder().encode('{"v":2'), 8)
  assert.equal(BuyOf(later), null)
  assert.equal(SoldOf(BuyRecord(buyMsg)), null)
})

test('10. no file of the app but src/x2.ts imports vendor/x2sdk', () => {
  const offenders: string[] = []
  for (const dir of ['src', 'office', 'front']) {
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (/\.ts$/.test(f) && `${dir}/${f}` !== 'src/x2.ts' && /from ['"][^'"]*vendor\/x2sdk/.test(readFileSync(`${dir}/${f}`, 'utf-8'))) {
        offenders.push(`${dir}/${f}`)
      }
    }
  }
  assert.deepEqual(offenders, [])
})

test('11. each preset builds its seats in order, each at its own place, no sections overlapping', () => {
  for (const p of PRESETS) {
    const g = Build(p.layout)
    assert.equal(g.seats.length, Total(p.layout), p.id)
    assert.deepEqual(g.seats.map((x) => x.number), g.seats.map((_, i) => i + 1), p.id)
    const first = p.layout.sections[0], last = p.layout.sections.at(-1)!
    assert.deepEqual([g.seats[0].section.name, g.seats[0].row, g.seats[0].pos], [first.name, 1, 1], p.id)
    assert.deepEqual([g.seats.at(-1)!.section.name, g.seats.at(-1)!.row, g.seats.at(-1)!.pos], [last.name, last.rows, last.perRow], p.id)
    assert.equal(new Set(g.seats.map((x) => `${x.x},${x.y}`)).size, g.seats.length, `${p.id}: two seats at one place`)
    const boxes = [...g.sections.values()]
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
      assert.ok(apart, `${p.id}: ${a.name} overlaps ${b.name}`)
    }
    assert.ok(g.seats.every((x) => x.x > 0 && x.y > 0 && x.x < g.viewW && x.y < g.viewH), `${p.id}: a seat off the drawing`)
  }
})

// A theatre: Stalls (15 x 30) nearest the stage, then Circle (8 x 36), then Balcony (6 x 40).
const THEATRE = PRESETS.find((p) => p.id === 'theatre')!.layout
const play = (state: SaleState, layout: Layout = THEATRE): Event => Ev('play', state, {
  layout,
  categories: [{ id: 'front', name: 'Front stalls', price: 90, color: '#ffc83d' }, { id: 'up', name: 'Upstairs', price: 30, color: '#5b6fd6' }],
  rules: [{ category: 'front', section: 'Stalls', rows: [1, 5] }, { category: 'up', section: 'Circle' }, { category: 'up', section: 'Balcony' }],
})

test('12. an event of its own layout sells in its order and refuses a seat past its last', () => {
  const out = Run(fresh(), [cat(play('on_sale')), buy(1, 'play', 0, 'a'), buy(2, 'play', 0, 'b', 'up'), buy(3, 'play', 978, 'c'), buy(4, 'play', 979, 'd'), buy(5, 'play', 200, 'e')])
  // seat 451 is the Circle's first: the Stalls hold 450; 978 is the Balcony's last; 200 is row 7 of the Stalls, which no rule sells
  assert.deepEqual(Text(out), ['a play:1 front 90', 'b play:451 up 30', 'c play:978 up 30', 'd play not_for_sale', 'e play not_for_sale'])
  const bad = play('draft')
  bad.rules = [...bad.rules, { category: 'up', section: 'Floor' }]
  assert.deepEqual(Problems(bad), ['a rule names section "Floor", which the hall lacks'])
})

test('13. a layout holds from the first version out of draft, across a crash', () => {
  const club: Layout = { sections: [{ name: 'Stalls', place: 'front', rows: 2, perRow: 3 }] }
  const SALE13: Input[] = [
    cat(play('draft', club)), cat(play('draft')),
    cat(play('on_sale')), buy(1, 'play', 0, 'a'),
    cat(play('on_sale', club)), buy(2, 'play', 0, 'b'), buy(3, 'play', 978, 'c'),
  ]
  const office = fresh()
  const whole = Run(office, SALE13)
  // the theatre holds: the club layout came after the sale opened
  assert.deepEqual(Text(whole), ['a play:1 front 90', 'b play:2 front 90', 'c play:978 up 30'])
  assert.equal(office.sales.get('play')!.layoutKept, true)
  for (let k = 0; k <= whole.length; k++) {
    const written = whole.slice(0, k)
    assert.deepEqual(Text([...written, ...Run(new BoxOffice(Replay(written)), SALE13)]), Text(whole), `crash after ${k} replies`)
  }
})

test('14. LayoutProblems refuses a hall of too many seats and a name used twice', () => {
  // 4800 + 100 seats: under the cap, so the name used twice is the one problem
  assert.deepEqual(LayoutProblems({ sections: [{ name: 'Huge', place: 'front', rows: 60, perRow: 80 }, { name: 'Huge', place: 'back', rows: 10, perRow: 10 }] }),
    ['section "Huge": a name of 1 to 24 characters, used once'])
  assert.deepEqual(LayoutProblems({ sections: [{ name: 'A', place: 'front', rows: 60, perRow: 80 }, { name: 'B', place: 'back', rows: 60, perRow: 80 }] }), ['the layout holds 9600 seats, more than 5000'])
  assert.deepEqual(LayoutProblems({ sections: [] }), ['the layout needs a section'])
})

// NOVA's categories over the Arena: VIP is the floor's rows 1-2 at 100, seats 1 to 40.
const HOLDS: Input[] = [
  cat(Ev('nova', 'on_sale')),
  holdIn(1, 'nova', 'o1', 0), holdIn(2, 'nova', 'o1', 0),
  holdIn(3, 'nova', 'o2', 1), holdIn(4, 'nova', 'o2', 0),
  settleIn(5, 'nova', 'o1', 'confirm'),
  settleIn(6, 'nova', 'o2', 'release'),
  holdIn(7, 'nova', 'o3', 0),
  settleIn(8, 'nova', 'o1', 'release'), settleIn(9, 'nova', 'o9', 'confirm'),
  holdIn(10, 'nova', 'o2', 0),
  buy(11, 'nova', 2, 'x'), buy(12, 'nova', 4, 'y'),
  settleIn(13, 'nova', 'o3', 'confirm'),
]

test('15. a held seat goes to no one else; confirm sells it, release frees it, a settle settles once', () => {
  const office = fresh()
  assert.deepEqual(Text2(Run(office, HOLDS)), [
    'hold o1 1 vip 100', 'hold o1 2 vip 100',
    'hold o2 taken', 'hold o2 3 vip 100',
    'confirm o1 1,2',
    'release o2 3',
    'hold o3 3 vip 100',
    'release o1 settled', 'confirm o9 no_such_order',
    'hold o2 settled',
    'x nova taken', 'y nova:4 vip 100',
    'confirm o3 3',
  ])
  const sale = office.sales.get('nova')!
  assert.deepEqual([sale.nsold, sale.revenue, sale.held.size], [4, 400, 0])
})

test('16. a crash after each prefix of the replies of holds and settles resumes with the same replies', () => {
  const whole = Run(fresh(), HOLDS)
  for (let k = 0; k <= whole.length; k++) {
    const written = whole.slice(0, k)
    assert.deepEqual(Text2([...written, ...Run(new BoxOffice(Replay(written)), HOLDS)]), Text2(whole), `crash after ${k} replies`)
  }
})

test('17. the count takes the seats held, sold and refused, and counts a seat held twice', () => {
  const whole = Run(fresh(), HOLDS.slice(0, 8)) // o1 confirmed (1, 2), o2 released, o3 holds 3
  assert.deepEqual(Count(whole, 'nova'), { nsold: 2, ntwice: 0, nheld: 1, nrefused: 1, revenue: 200 })
  const forged = [...whole, HeldRecord({ nonce: 99n, order: 'zz', event: 'nova', want: 3, seat: 3, ok: true, reason: 'ok', category: 'vip', price: 100, account: 'z', expires: 0 })]
  assert.equal(Count(forged, 'nova').ntwice, 1)
})

test('18. the hold and settle messages encode to fixed bytes and decode back', () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
  const hold = { nonce: 7n, order: 'o1', event: 'nova', seat: 0, category: 'vip', account: 'dev-1', contact: 'ab12', expires: 1795600000000 }
  const held = { nonce: 7n, order: 'o1', event: 'nova', want: 0, seat: 3, ok: true, reason: 'ok' as const, category: 'vip', price: 100, account: 'dev-1', expires: 1795600000000 }
  const settle = { nonce: 8n, order: 'o1', event: 'nova', action: 'confirm' as const, why: 'paid' }
  const order = { nonce: 8n, order: 'o1', event: 'nova', action: 'confirm' as const, ok: true, reason: 'ok' as const, seats: [3], why: 'paid' }
  assert.deepEqual(HoldOf(HoldRecord(hold)), hold)
  assert.deepEqual(HeldOf(HeldRecord(held)), held)
  assert.deepEqual(SettleOf(SettleRecord(settle)), settle)
  assert.deepEqual(OrderOf(OrderRecord(order)), order)
  assert.equal(hex(SettleRecord(settle)), GOLDEN_SETTLE)
  assert.equal(SettleOf(HoldRecord(hold)), null)
})
const GOLDEN_SETTLE = '04080000570000007b2276223a312c226e6f6e6365223a2238222c226f72646572223a226f31222c226576656e74223a226e6f7661222c22616374696f6e223a22636f6e6669726d222c22776879223a2270616964227d' // {"v":1,"nonce":"8","order":"o1","event":"nova","action":"confirm","why":"paid"}
