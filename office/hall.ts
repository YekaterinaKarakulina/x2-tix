// The box office's logic, apart from the network: the sales of every event, the decision for
// each request, and the recovery of both from the reply stream.
//
// An operator writes each version of an event to /public/tix/catalog (src/model.ts): its price
// categories, the rules that put seats into them, and its sale state.  A buyer writes a BuyMsg
// to /public/tix/req: an event, a seat or 0 for the best free seat, optionally of one category.
// The box office answers each with one SoldMsg on /public/tix/reply: the seat sold, its category
// and price, or ok:N with the reason.  The best free seat is the free seat on sale with the
// lowest number, the one nearest the stage (src/hall.ts).
//
// The reply stream is the box office's record of what it did, in order.  A box office that
// starts reads it to its eof (Replay), and so holds every seat sold and every request answered.
// It then reads the catalog to its eof, and the request stream from its start: it passes over
// each request the replies answered, in order, and decides every later one live.  A crash
// between a decision and its reply leaves no reply, so the next start decides that request
// again from the seats the replies record.  Each seat thus sells once across restarts.  A seat
// sold keeps its buyer when the operator moves it to another category or off sale.
//
// An event's layout, which numbers its seats, holds from the first version that leaves draft:
// a later version's layout is passed over, so a seat number never moves under a ticket sold.
// The rule rests on the catalog alone, so a restart, which reads the replies before the
// catalog, holds the same layout.

import { SeatCategories, type Category, type Event } from '../src/model'
import { BuyOf, EventOf, SoldOf, SoldRecord, type Reason, type StatsMsg } from '../src/tixmsg'

// The seats of one event: who holds each, and what the sale took, by category.
export class Sale {
  ev: Event | null = null // the event's latest version, or null while the catalog names none
  cats: (Category | null)[] = [] // each seat's category; null: not on sale
  owner = new Map<number, string>() // each sold seat's buyer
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

  // Record that SEAT sold to ACCOUNT in category CAT for PRICE.  Throws when the seat is taken.
  sell(seat: number, account: string, cat: string, price: number) {
    if (!Number.isInteger(seat) || seat < 1 || this.owner.has(seat)) {
      throw new Error(`tix: seat ${seat} is not free to sell to ${account}`)
    }
    this.owner.set(seat, account)
    this.nsold++
    this.revenue += price
    const s = this.sold.get(cat) ?? { n: 0, revenue: 0 }
    s.n++
    s.revenue += price
    this.sold.set(cat, s)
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

// A request the reply stream answered, as the reply records it.
export interface Answered {
  nonce: bigint
  event: string
  want: number
  account: string
}

// What the reply stream records: the seats each event sold, and the requests it answered in order.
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

// Read the reply stream's records REPLIES in order into the seats they sold.  Any record other
// than a SoldMsg, such as a reply of version 1, is passed over.  Throws when a reply sells a
// seat that is taken: the stream then records a seat sold twice, and the box office refuses to
// go on from it.
export function Replay(replies: Iterable<Uint8Array>): Log {
  const ret: Log = { sales: new Map(), answered: [] }
  for (const payload of replies) {
    const m = SoldOf(payload)
    if (m) {
      if (m.ok) SaleOf(ret.sales, m.event).sell(m.seat, m.account, m.category, m.price)
      ret.answered.push({ nonce: m.nonce, event: m.event, want: m.want, account: m.account })
    }
  }
  return ret
}

// The count of an event's sale, as anyone may take it again from the reply stream.
export interface Tally {
  nsold: number // seats some reply sold, each counted once
  ntwice: number // of those, the seats more than one reply sold
  nrefused: number // replies that sold nothing
  revenue: number
}

// Count the sale of EVENT the reply stream's records REPLIES record.  Unlike Replay, it goes on
// past a seat sold twice and counts it, since that is what it checks.
export function Count(replies: Iterable<Uint8Array>, event: string): Tally {
  const sold = new Map<number, number>()
  const ret: Tally = { nsold: 0, ntwice: 0, nrefused: 0, revenue: 0 }
  for (const payload of replies) {
    const m = SoldOf(payload)
    if (m && m.event === event) {
      if (m.ok) {
        sold.set(m.seat, (sold.get(m.seat) ?? 0) + 1)
        ret.revenue += m.price
      } else {
        ret.nrefused++
      }
    }
  }
  ret.nsold = sold.size
  ret.ntwice = [...sold.values()].filter((n) => n > 1).length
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

  // Take record PAYLOAD of the request stream.  A request the Log answered returns null after
  // a check that it is the request the reply names; any other request is decided and returns
  // its reply.  A record that is no BuyMsg returns null.  Throws when the request stream and the
  // replies disagree.
  request(payload: Uint8Array): Uint8Array | null {
    const req = BuyOf(payload)
    if (!req) return null
    if (this.#next < this.#answered.length) {
      const a = this.#answered[this.#next]
      if (a.nonce !== req.nonce || a.event !== req.event || a.want !== req.seat || a.account !== req.account) {
        throw new Error(
          `tix: reply ${this.#next} answers nonce:${a.nonce} event:${a.event} want:${a.want} account:${a.account},` +
            ` but the request read is nonce:${req.nonce} event:${req.event} want:${req.seat} account:${req.account}`,
        )
      }
      this.#next++
      return null
    }
    const sale = SaleOf(this.sales, req.event)
    const { seat, reason } = sale.offer(req.seat, req.category)
    const cat = seat > 0 ? sale.cats[seat - 1]! : null
    if (cat) sale.sell(seat, req.account, cat.id, cat.price)
    sale.nrequest++
    if (!cat) sale.nrefused++
    return SoldRecord({
      nonce: req.nonce, event: req.event, want: req.seat, seat, ok: cat !== null, reason,
      category: cat?.id ?? '', price: cat?.price ?? 0, account: req.account,
    })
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
        revenue: sale.revenue, refused: sale.nrefused, requests: sale.nrequest, started,
        categories: sale.ev.categories.map((c) => ({
          id: c.id, cap: cap.get(c.id) ?? 0, sold: sale.sold.get(c.id)?.n ?? 0, revenue: sale.sold.get(c.id)?.revenue ?? 0,
        })),
      })
    }
    return ret
  }
}
