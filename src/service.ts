// The box office as the buyers' site knows it, and the site as one of its buyers.
//
// The site reads the catalog (/public/tix/catalog): the home page lists its events, an event's
// page (?event=<id>) follows that one.  It reads every reply (/public/tix/reply) from the first
// and follows the tail, so it draws each hall however late it opens: a seat a HeldMsg gives is
// held, an OrderMsg confirm sells its order's seats and a release frees them, and a SoldMsg
// sells a seat at once.  It tallies every event, which the home page counts the seats left of,
// and counts a seat given twice, which the box office promises never happens.
//
// A buyer asks the front (front/server.ts) over HTTP, since only the front writes requests:
// reserve() solves a proof of work (pow.ts) and holds the seats for an order, pay() pays it
// through the front's payment adapter, cancel() releases it.  The front answers a hold with the
// order's claim, the one proof of its buyer, and the site keeps each order with its claim in
// local storage (SavedOrders), so a reload goes on with it and My orders lists it.  The buyer's
// account is this browser's: fan- and five letters, kept in local storage.

import { Client, EndText, FetchFlags, MessagesOf, readStream, TAIL, type ClientEvent, type Refusal, type StreamRead } from './x2'
import { EventOf, HeldOf, OrderOf, SoldOf, type Reason } from './tixmsg'
import type { Event } from './model'
import { Solve, type Challenge } from './pow'

export const REPLY_PATH = '/public/tix/reply'
export const CATALOG_PATH = '/public/tix/catalog'
const RETRY_MS = 3000
const MAX_FLASH = 200
// the account a page buys under starts so; any other buyer counts as another fan's
export const FAN_PREFIX = 'fan-'

// A highlight of a seat: a sale or a hold, or a seat released.
export interface Flash {
  seat: number
  kind: 'sold' | 'clash'
  at: number
}

// An order of this browser, as the front tells it.
export interface Order {
  order: string
  event: string
  state: 'held' | 'confirmed' | 'released'
  why: string
  expires: number
  currency: string
  seats: { seat: number; label: string; category: string; price: number; code?: string }[] // code: a paid seat's ticket
  total: number
  claim?: string // in the answer to the hold alone
  refused?: { want: number; reason: Reason }[]
}

// An order this browser made, as local storage keeps it, newest first: its id, its claim, its
// event, and when it was made.  The list keeps the newest MAX_SAVED.
export interface SavedOrder {
  order: string
  claim: string
  event: string
  at: number
}
const ORDERS_KEY = 'x2tix.orders'
const MAX_SAVED = 200

export function SavedOrders(): SavedOrder[] {
  try {
    const v = JSON.parse(localStorage.getItem(ORDERS_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x) => x && typeof x.order === 'string' && typeof x.claim === 'string' && typeof x.event === 'string') : []
  } catch {
    return []
  }
}

function SaveOrder(o: SavedOrder) {
  localStorage.setItem(ORDERS_KEY, JSON.stringify([o, ...SavedOrders().filter((x) => x.order !== o.order)].slice(0, MAX_SAVED)))
}

// How saved order S stands, as the front tells it; rejects with the front's reason.
export function FetchOrder(s: Pick<SavedOrder, 'order' | 'claim'>): Promise<Order> {
  return Api<Order>(`order?order=${encodeURIComponent(s.order)}&claim=${encodeURIComponent(s.claim)}`)
}

// The front's check of ticket CODE: good, with its event and seat, or the reason it is not.
export type Checked =
  | { ok: true; event: string; seat: number; order: string; category: string; price: number; title: string; date: string; venue: string; currency: string; label: string }
  | { ok: false; why: string }
export function CheckTicket(code: string): Promise<Checked> {
  return Api<Checked>('check', { code })
}

const ClaimOf = (order: string) => SavedOrders().find((x) => x.order === order)?.claim ?? ''

// What the replies record of one event: each held or sold seat's buyer, the held ones, the
// prices, and the counts.
export interface Tally {
  owner: Map<number, string>
  held: Set<number>
  price: Map<number, number>
  nreply: number
  nrefused: number
  ndouble: number // replies that gave a seat already held or sold
}

const NewTally = (): Tally => ({ owner: new Map(), held: new Set(), price: new Map(), nreply: 0, nrefused: 0, ndouble: 0 })
const NO_TALLY = NewTally()

export type ServiceStatus = 'connecting' | 'waiting' | 'live' | 'offline' | 'failed'

// The URL of the gateway that serves this page: the page's own origin, at /.well-known/x2,
// which the dev server or Caddy relays.
export function SameOriginGw(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/.well-known/x2`
}

// The account this browser buys under: fan- and five letters, kept in local storage, so the
// seats it bought stay its own across visits.
function Account(): string {
  const key = 'x2tix.account'
  let ret = localStorage.getItem(key) ?? ''
  if (!/^fan-[a-z0-9]{5}$/.test(ret)) {
    ret = `${FAN_PREFIX}${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`
    localStorage.setItem(key, ret)
  }
  return ret
}

// Call the front at api/PATH with BODY (a GET without one), and settle with its answer; reject
// with the front's error text.
async function Api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`api/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({ error: `the front answered ${res.status}` }))
  if (!res.ok) throw new Error(json.error ?? `the front answered ${res.status}`)
  return json as T
}

export class Service {
  readonly client: Client
  readonly name = Account()
  // the event the address names; '' on the home page, which follows no one event
  readonly wanted: string
  events = new Map<string, Event>() // the catalog's latest version of each event
  event: Event | null = null // the event the page follows
  order: Order | null = null // this browser's order of the event, the last one
  flashes: Flash[] = []
  status: ServiceStatus = 'connecting'
  why = ''
  #sales = new Map<string, Tally>()
  #reads: { read: StreamRead; take: (payload: Uint8Array, pos: bigint) => void }[] = []
  #joined = false
  #liveFrom = TAIL // the reply stream's eof when the read opened; below it is the past
  #listeners: Array<() => void> = []

  // The site's view of the box office, on a Client that dials the gateway GW, following the event
  // WANTED, or none when WANTED is ''.
  constructor(gw: string = SameOriginGw(), wanted = '') {
    this.wanted = wanted
    this.client = new Client({ gw, hb: true })
    this.client.on((ev) => this.#event(ev))
    const saved = wanted ? localStorage.getItem(`x2tix.order.${wanted}`) : null
    if (saved) this.refresh(saved)
  }

  // What the replies record of event ID, whether the page follows it or not.
  tally(id: string): Tally {
    return this.#sales.get(id) ?? NO_TALLY
  }
  // What the replies record of the event the page follows.
  get owner(): Map<number, string> {
    return this.#tally().owner
  }
  get held(): Set<number> {
    return this.#tally().held
  }
  get ndouble(): number {
    return this.#tally().ndouble
  }
  #tally(): Tally {
    return (this.event && this.#sales.get(this.event.id)) || NO_TALLY
  }

  onChange(fn: () => void): () => void {
    this.#listeners = [...this.#listeners, fn]
    return () => {
      this.#listeners = this.#listeners.filter((l) => l !== fn)
    }
  }

  start() {
    this.client.start()
  }

  // Hold SEATS of the event, or the best N free seats of CATEGORY, for a new order of EMAIL:
  // solve the front's proof of work, then hold.  Settles with the order, whose refused lists the
  // seats that were not; rejects with the front's reason.
  async reserve(want: { seats: number[] } | { best: { category: string; n: number } }, email: string): Promise<Order> {
    if (!this.event) throw new Error('no event')
    const pow = await Solve(await Api<Challenge>('challenge'))
    const order = await Api<Order>('hold', { event: this.event.id, ...want, email, device: this.name, pow })
    if (order.seats.length && order.claim) SaveOrder({ order: order.order, claim: order.claim, event: order.event, at: Date.now() })
    this.#setOrder(order.seats.length ? order : null)
    return order
  }

  // Pay the order through the front's payment adapter; a provider's page, when it names one,
  // takes the buyer there.
  async pay(): Promise<void> {
    if (!this.order) return
    const r = await Api<Order & { redirect?: string }>('pay', { order: this.order.order, claim: ClaimOf(this.order.order) })
    if (r.redirect) {
      location.href = r.redirect
      return
    }
    this.#setOrder(r)
  }

  // Release the order's seats.
  async cancel(): Promise<void> {
    if (!this.order) return
    this.#setOrder(await Api<Order>('cancel', { order: this.order.order, claim: ClaimOf(this.order.order) }))
  }

  // Ask the front how order ID stands, as after a reload or a provider's page.
  async refresh(id: string): Promise<void> {
    try {
      this.#setOrder(await FetchOrder({ order: id, claim: ClaimOf(id) }))
    } catch {
      this.#setOrder(null)
    }
  }

  #setOrder(o: Order | null) {
    this.order = o
    const key = `x2tix.order.${this.wanted}`
    if (o && o.state === 'held') localStorage.setItem(key, o.order)
    else localStorage.removeItem(key)
    this.#notify()
  }

  // Return the highlights that replies brought since the last call, and forget them.
  drainFlashes(): Flash[] {
    const ret = this.flashes
    this.flashes = []
    return ret
  }

  #event(ev: ClientEvent) {
    if (ev.kind === 'authok' && !this.#joined) {
      this.#joined = true
      this.#tryJoin()
    } else if (ev.kind === 'authok' && this.status === 'offline') {
      this.status = 'live'
      this.#notify()
    } else if (ev.kind === 'records') {
      // readStream records a fetch's request id as it makes the fetch, before any of its records
      for (const { read, take } of this.#reads) {
        for (const [sid, rid] of read.fetches) {
          if (rid === ev.rid) {
            for (const m of MessagesOf(ev, sid)) take(m.payload, m.pos)
            this.#notify()
          }
        }
      }
    } else if (ev.kind === 'disconnected' && this.status === 'live') {
      this.status = 'offline'
      this.#notify()
    } else if (ev.kind === 'ended') {
      this.#fail(EndText(ev.reason, ev.error))
    }
  }

  #tryJoin() {
    try {
      this.#follow(CATALOG_PATH, (p) => this.#takeEvent(p))
      this.#follow(REPLY_PATH, (p, pos) => this.#takeReply(p, pos, Date.now()), (eof) => (this.#liveFrom = eof))
      this.status = 'live'
      this.why = ''
      this.#notify()
    } catch (e) {
      this.status = 'waiting'
      this.why = String(e instanceof Error ? e.message : e)
      this.#notify()
      setTimeout(() => this.#tryJoin(), RETRY_MS)
    }
  }

  // Read stream NAME from its first record on, following the tail, handing each record to TAKE.
  // OPENED hears the stream's eof when the read opened.
  #follow(name: string, take: (payload: Uint8Array, pos: bigint) => void, opened: (eof: bigint) => void = () => {}) {
    const read = readStream(this.client, name, (o) => {
      opened(o.eof)
      return [o.beg, TAIL]
    }, new FetchFlags(), (ref: Refusal) => this.#fail(`the client refused the read of ${name}, why ${ref.why}`))
    this.#reads.push({ read, take })
  }

  #takeEvent(payload: Uint8Array) {
    const ev = EventOf(payload)?.event
    if (!ev) return
    this.events.set(ev.id, ev)
    if (this.wanted && ev.id === this.wanted) this.event = ev
  }

  #flash(seat: number, kind: Flash['kind'], now: number) {
    this.flashes.push({ seat, kind, at: now })
    if (this.flashes.length > MAX_FLASH) this.flashes.shift()
  }

  // Take one record of the replies into the tally of its event; the catalog may name the event
  // after its replies arrive.  Only a reply of the followed event at or past the open's eof
  // flashes its seat: the past draws the hall without a burst.
  #takeReply(payload: Uint8Array, pos: bigint, now: number) {
    const sold = SoldOf(payload), held = !sold && HeldOf(payload), order = !sold && !held && OrderOf(payload)
    const m = sold || held || order
    if (!m) return
    let t = this.#sales.get(m.event)
    if (!t) {
      t = NewTally()
      this.#sales.set(m.event, t)
    }
    const live = pos >= this.#liveFrom && m.event === this.event?.id
    const give = (seat: number, account: string, price: number) => {
      if (t!.owner.has(seat)) t!.ndouble++
      t!.owner.set(seat, account)
      t!.price.set(seat, price)
      if (live) this.#flash(seat, 'sold', now)
    }
    if (sold || held) {
      const s = (sold || held)!
      t.nreply++
      if (s.ok) {
        give(s.seat, s.account, s.price)
        if (held) t.held.add(held.seat)
      } else {
        t.nrefused++
        if (live && s.want > 0) this.#flash(s.want, 'clash', now)
      }
    } else if (order && order.ok) {
      for (const seat of order.seats) {
        t.held.delete(seat)
        if (order.action === 'release') {
          t.owner.delete(seat)
          t.price.delete(seat)
        }
      }
      // this browser's order settled somewhere else, by a payment or its expiry: ask how it stands
      if (this.order?.order === order.order) this.refresh(order.order)
    }
  }

  #fail(why: string) {
    if (this.status !== 'failed') {
      this.status = 'failed'
      this.why = why
      this.#notify()
    }
  }

  #notify() {
    for (const fn of this.#listeners) fn()
  }
}
