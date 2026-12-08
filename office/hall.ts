// The box office's logic, apart from the network: the sales of every event, the decision for
// each request, and the recovery of both from the reply stream.
//
// An operator writes each version of an event to /public/tix/catalog (src/model.ts): its price
// categories, the rules that put seats into them, its layout and its sale state.  The front
// (front/), the one writer of buyers' requests, holds seats for an order with a HoldMsg each: a
// seat, or 0 for the best free seat, optionally of one category.  The box office answers each
// with a HeldMsg: the seat held at its category's price, or ok:N with the reason.  A held seat
// is no one else's, but not sold: the front then settles the order with a SettleMsg, confirm
// once it is paid, which sells its seats, or release, which puts them back on sale, when the
// buyer cancels or the hold expires.  The box office answers each with an OrderMsg.  It keeps no
// clock: a hold ends only by a release the front writes, so a restart decides as the first run.
// A BuyMsg, which sells a seat at once, serves load tests (office/main.ts sim).  The best free
// seat is the free seat on sale with the lowest number, the one nearest the stage.
//
// The reply stream is the box office's record of what it did, in order.  A box office that
// starts reads it to its eof (Replay), and so holds every seat held and sold and every request
// answered.  It then reads the catalog to its eof, and the request stream from its start: it
// passes over each request the replies answered, in order, and decides every later one live.  A
// crash between a decision and its reply leaves no reply, so the next start decides that
// request again from the seats the replies record.  Each seat thus sells once across restarts.
// A seat sold keeps its buyer when the operator moves it to another category or off sale.
//
// An event's layout, which numbers its seats, holds from the first version that leaves draft:
// a later version's layout is passed over, so a seat number never moves under a ticket sold.
// The rule rests on the catalog alone, so a restart, which reads the replies before the
// catalog, holds the same layout.

import { SeatCategories, type Category, type Event } from '../src/model'
import {
  BuyOf, EventOf, HeldOf, HeldRecord, HoldOf, OrderOf, OrderRecord, SettleOf, SoldOf, SoldRecord,
  type Action, type Reason, type StatsMsg,
} from '../src/tixmsg'

// An order: its held or sold seats, and how it stands.
export interface Order {
  seats: number[]
  state: 'held' | 'confirmed' | 'released'
  account: string
  expires: number
}

// The seats of one event: who holds each, and what the sale took, by category.
export class Sale {
  ev: Event | null = null // the event's latest version, or null while the catalog names none
  cats: (Category | null)[] = [] // each seat's category; null: not on sale
  owner = new Map<number, string>() // each held or sold seat's buyer
  held = new Map<number, { order: string; category: string; price: number }>() // the seats held, not sold yet
  orders = new Map<string, Order>()
  frozen: Event['layout'] | null = null // the layout of the first version out of draft
  layoutKept = false // a later version brought another layout, which the box office passed over
  nsold = 0
  revenue = 0
  sold = new Map<string, { n: number; revenue: number }>() // by category id, as the replies record
  nrequest = 0 // requests this box office decided since it started
  nrefused = 0 // of those, the ones it refused

  // Take version EV of the event: its categories and state apply to every later request; its
  // layout does while the event never left draft.
  setEvent(ev: Event) {
    if (this.frozen !== null && JSON.stringify(ev.layout ?? null) !== JSON.stringify(this.frozen ?? null)) {
      ev = { ...ev, layout: this.frozen ?? undefined }
      this.layoutKept = true
    }
    if (this.frozen === null && ev.state !== 'draft') this.frozen = ev.layout ?? undefined
    this.ev = ev
    this.cats = SeatCategories(ev)
  }

  #take(seat: number, account: string) {
    if (!Number.isInteger(seat) || seat < 1 || this.owner.has(seat)) {
      throw new Error(`tix: seat ${seat} is not free to give to ${account}`)
    }
    this.owner.set(seat, account)
  }

  #count(cat: string, price: number) {
    this.nsold++
    this.revenue += price
    const s = this.sold.get(cat) ?? { n: 0, revenue: 0 }
    s.n++
    s.revenue += price
    this.sold.set(cat, s)
  }

  // Record that SEAT sold to ACCOUNT in category CAT for PRICE.  Throws when the seat is taken.
  sell(seat: number, account: string, cat: string, price: number) {
    this.#take(seat, account)
    this.#count(cat, price)
  }

  // Record that SEAT is held for ORDER of ACCOUNT, at PRICE of category CAT, until EXPIRES.
  // Throws when the seat is taken.
  hold(seat: number, order: string, account: string, cat: string, price: number, expires: number) {
    this.#take(seat, account)
    this.held.set(seat, { order, category: cat, price })
    const o = this.orders.get(order) ?? { seats: [], state: 'held', account, expires }
    o.seats.push(seat)
    this.orders.set(order, o)
  }

  // Settle ORDER by ACTION: confirm sells its held seats, release frees them.  Returns the seats
  // it moved, or the reason it moved none: no_such_order, or settled when the order settled
  // before.
  settle(order: string, action: Action): { seats: number[]; reason: Reason } {
    const o = this.orders.get(order)
    if (!o) return { seats: [], reason: 'no_such_order' }
    if (o.state !== 'held') return { seats: [], reason: 'settled' }
    for (const seat of o.seats) {
      const h = this.held.get(seat)!
      this.held.delete(seat)
      if (action === 'confirm') this.#count(h.category, h.price)
      else this.owner.delete(seat)
    }
    o.state = action === 'confirm' ? 'confirmed' : 'released'
    return { seats: [...o.seats], reason: 'ok' }
  }

  // The seat a request for WANT (0: the best free seat, of CATEGORY when it names one) gets,
  // or 0 with the reason it is refused.
  offer(want: number, category: string): { seat: number; reason: Reason } {
    if (!this.ev) return { seat: 0, reason: 'no_such_event' }
    if (this.ev.state !== 'on_sale') return { seat: 0, reason: 'not_on_sale' }
    if (want === 0) {
      for (let i = 0; i < this.cats.length; i++) {
        const c = this.cats[i]
        if (c && !this.owner.has(i + 1) && (category === '' || c.id === category)) return { seat: i + 1, reason: 'ok' }
      }
      return { seat: 0, reason: 'sold_out' }
    }
    if (!Number.isInteger(want) || want < 1 || want > this.cats.length || !this.cats[want - 1]) return { seat: 0, reason: 'not_for_sale' }
    if (this.owner.has(want)) return { seat: 0, reason: 'taken' }
    return { seat: want, reason: 'ok' }
  }
}

// A request the reply stream answered, as the reply records it: its kind, and what identifies
// it beside its nonce.
export interface Answered {
  kind: 'buy' | 'hold' | 'settle'
  nonce: bigint
  event: string
  want: number // the seat a buy or hold asked for; 0 for a settle
  who: string // the account of a buy, the order of a hold or settle
}

// What the reply stream records: the seats each event holds and sold, and the requests it
// answered in order.
export interface Log {
  sales: Map<string, Sale>
  answered: Answered[]
}

function SaleOf(sales: Map<string, Sale>, id: string): Sale {
  let ret = sales.get(id)
  if (!ret) {
    ret = new Sale()
    sales.set(id, ret)
  }
  return ret
}

// Read the reply stream's records REPLIES in order into the seats they hold and sold.  Any
// record of no kind this box office writes, such as a reply of version 1, is passed over.
// Throws when a reply gives a seat that is taken: the stream then records a seat given twice,
// and the box office refuses to go on from it.
export function Replay(replies: Iterable<Uint8Array>): Log {
  const ret: Log = { sales: new Map(), answered: [] }
  for (const payload of replies) {
    const sold = SoldOf(payload)
    const held = !sold && HeldOf(payload)
    const order = !sold && !held && OrderOf(payload)
    if (sold) {
      if (sold.ok) SaleOf(ret.sales, sold.event).sell(sold.seat, sold.account, sold.category, sold.price)
      ret.answered.push({ kind: 'buy', nonce: sold.nonce, event: sold.event, want: sold.want, who: sold.account })
    } else if (held) {
      if (held.ok) SaleOf(ret.sales, held.event).hold(held.seat, held.order, held.account, held.category, held.price, held.expires)
      ret.answered.push({ kind: 'hold', nonce: held.nonce, event: held.event, want: held.want, who: held.order })
    } else if (order) {
      if (order.ok) SaleOf(ret.sales, order.event).settle(order.order, order.action)
      ret.answered.push({ kind: 'settle', nonce: order.nonce, event: order.event, want: 0, who: order.order })
    }
  }
  return ret
}

// The count of an event's sale, as anyone may take it again from the reply stream.
export interface Tally {
  nsold: number // seats sold, each counted once
  ntwice: number // replies that gave a seat already held or sold
  nheld: number // seats held for orders not settled
  nrefused: number // holds and buys that got nothing
  revenue: number
}

// Count the sale of EVENT the reply stream's records REPLIES record.  Unlike Replay, it goes on
// past a seat given twice and counts it, since that is what it checks.
export function Count(replies: Iterable<Uint8Array>, event: string): Tally {
  const taken = new Set<number>()
  const sold = new Set<number>()
  const held = new Map<number, number>() // seat: price
  const orders = new Map<string, number[]>()
  const ret: Tally = { nsold: 0, ntwice: 0, nheld: 0, nrefused: 0, revenue: 0 }
  const give = (seat: number) => (taken.has(seat) ? (ret.ntwice++, false) : (taken.add(seat), true))
  for (const payload of replies) {
    const s = SoldOf(payload), h = HeldOf(payload), o = OrderOf(payload)
    if (s && s.event === event) {
      if (!s.ok) ret.nrefused++
      else if (give(s.seat)) {
        sold.add(s.seat)
        ret.revenue += s.price
      }
    } else if (h && h.event === event) {
      if (!h.ok) ret.nrefused++
      else if (give(h.seat)) {
        held.set(h.seat, h.price)
        orders.set(h.order, [...(orders.get(h.order) ?? []), h.seat])
      }
    } else if (o && o.event === event && o.ok) {
      for (const seat of o.seats) {
        if (!held.has(seat)) continue
        if (o.action === 'confirm') {
          sold.add(seat)
          ret.revenue += held.get(seat)!
        } else {
          taken.delete(seat)
        }
        held.delete(seat)
      }
    }
  }
  ret.nsold = sold.size
  ret.nheld = held.size
  return ret
}

// The box office: it takes each record of the catalog and the request stream in the order it
// reads them, and returns the record to write to the reply stream, or null.  Made from the Log
// of the reply stream, it first passes over the requests the Log answered.
export class BoxOffice {
  readonly sales: Map<string, Sale>
  #answered: Answered[]
  #next = 0 // the first entry of #answered no request read so far matched

  constructor(log: Log) {
    this.sales = log.sales
    this.#answered = log.answered
  }

  // Whether every request the Log answered was read again.
  get caughtUp(): boolean {
    return this.#next === this.#answered.length
  }

  // Take record PAYLOAD of the catalog: an event's version replaces its earlier one.
  catalog(payload: Uint8Array) {
    const m = EventOf(payload)
    if (m) SaleOf(this.sales, m.event.id).setEvent(m.event)
  }

  // Whether the request A, which the Log answered, is the request read, R; true passes over it.
  // Throws when they disagree: the request stream and the replies tell two stories.
  #answeredQ(r: Answered): boolean {
    if (this.#next >= this.#answered.length) return false
    const a = this.#answered[this.#next]
    if (a.kind !== r.kind || a.nonce !== r.nonce || a.event !== r.event || a.want !== r.want || a.who !== r.who) {
      throw new Error(
        `tix: reply ${this.#next} answers ${a.kind} nonce:${a.nonce} event:${a.event} want:${a.want} who:${a.who},` +
          ` but the request read is ${r.kind} nonce:${r.nonce} event:${r.event} want:${r.want} who:${r.who}`,
      )
    }
    this.#next++
    return true
  }

  // Take record PAYLOAD of the request stream.  A request the Log answered returns null after
  // a check that it is the request the reply names; any other request is decided and returns
  // its reply.  A record that is no request returns null.
  request(payload: Uint8Array): Uint8Array | null {
    const buy = BuyOf(payload)
    const hold = !buy && HoldOf(payload)
    const settle = !buy && !hold && SettleOf(payload)
    if (buy) {
      if (this.#answeredQ({ kind: 'buy', nonce: buy.nonce, event: buy.event, want: buy.seat, who: buy.account })) return null
      const sale = SaleOf(this.sales, buy.event)
      const { seat, reason } = sale.offer(buy.seat, buy.category)
      const cat = seat > 0 ? sale.cats[seat - 1]! : null
      if (cat) sale.sell(seat, buy.account, cat.id, cat.price)
      sale.nrequest++
      if (!cat) sale.nrefused++
      return SoldRecord({
        nonce: buy.nonce, event: buy.event, want: buy.seat, seat, ok: cat !== null, reason,
        category: cat?.id ?? '', price: cat?.price ?? 0, account: buy.account,
      })
    }
    if (hold) {
      if (this.#answeredQ({ kind: 'hold', nonce: hold.nonce, event: hold.event, want: hold.seat, who: hold.order })) return null
      const sale = SaleOf(this.sales, hold.event)
      const settled = sale.orders.get(hold.order)?.state ?? 'held'
      const offer: { seat: number; reason: Reason } = settled !== 'held' ? { seat: 0, reason: 'settled' } : sale.offer(hold.seat, hold.category)
      const cat = offer.seat > 0 ? sale.cats[offer.seat - 1]! : null
      if (cat) sale.hold(offer.seat, hold.order, hold.account, cat.id, cat.price, hold.expires)
      sale.nrequest++
      if (!cat) sale.nrefused++
      return HeldRecord({
        nonce: hold.nonce, order: hold.order, event: hold.event, want: hold.seat, seat: offer.seat, ok: cat !== null,
        reason: offer.reason, category: cat?.id ?? '', price: cat?.price ?? 0, account: hold.account, expires: hold.expires,
      })
    }
    if (settle) {
      if (this.#answeredQ({ kind: 'settle', nonce: settle.nonce, event: settle.event, want: 0, who: settle.order })) return null
      const sale = SaleOf(this.sales, settle.event)
      const { seats, reason } = sale.settle(settle.order, settle.action)
      sale.nrequest++
      if (reason !== 'ok') sale.nrefused++
      return OrderRecord({
        nonce: settle.nonce, order: settle.order, event: settle.event, action: settle.action, ok: reason === 'ok',
        reason, seats, why: settle.why,
      })
    }
    return null
  }

  // The counts of every event the catalog names, taken AT, by a box office that started STARTED.
  stats(at: number, started: number): StatsMsg[] {
    const ret: StatsMsg[] = []
    for (const [id, sale] of this.sales) {
      if (!sale.ev) continue
      const cap = new Map<string, number>()
      for (const c of sale.cats) if (c) cap.set(c.id, (cap.get(c.id) ?? 0) + 1)
      ret.push({
        at, event: id, state: sale.ev.state, cap: sale.cats.filter((c) => c !== null).length, sold: sale.nsold,
        revenue: sale.revenue, held: sale.held.size, refused: sale.nrefused, requests: sale.nrequest, started,
        categories: sale.ev.categories.map((c) => ({
          id: c.id, cap: cap.get(c.id) ?? 0, sold: sale.sold.get(c.id)?.n ?? 0, revenue: sale.sold.get(c.id)?.revenue ?? 0,
        })),
      })
    }
    return ret
  }
}
