// The box office as the buyers' page knows it, and the page as one of its buyers.
//
// The page reads the catalog (/public/tix/catalog): the home page lists its events, an event's
// page (?event=<id>) follows that one.  A buyer asks for a seat by writing a BuyMsg
// (tixmsg.ts) to /public/tix/req: the event, a seat number or 0 for the best free seat, and the
// buyer's account.  The box office (office/) reads the requests in the order the stream holds
// them, sells each seat to the first request that names it free, and writes one SoldMsg per
// request to /public/tix/reply: the seat sold with its category and price, or ok:N with the
// reason.
//
// The page reads every reply from the first and follows the tail, so it draws the whole hall
// however late it opens, and tallies the replies of every event, which the home page counts
// the seats left of.  It counts the sales itself:
// a seat that two replies sell counts as sold twice, which the box office promises never
// happens.  Its requests and their answers it keeps by nonce.

import { Client, EndText, FetchFlags, MessagesOf, openWriter, readStream, ReopenedError, TAIL, type ClientEvent, type Refusal, type StreamRead, type Writer } from './x2'
import { BuyRecord, EventOf, SoldOf, type Reason } from './tixmsg'
import type { Event } from './model'

export const REQ_PATH = '/public/tix/req'
export const REPLY_PATH = '/public/tix/reply'
export const CATALOG_PATH = '/public/tix/catalog'
// how long the page waits before it asks again for a stream that did not open
const RETRY_MS = 3000
// how long a request of the page may wait for its reply before the page says so
const TIMEOUT_MS = 5000
// the most highlights the page keeps for its next frame
const MAX_FLASH = 200
// the account a page buys under starts so; any other buyer counts as another fan's
export const FAN_PREFIX = 'fan-'

// A highlight of a seat: a sale, or a request a reply refused.
export interface Flash {
  seat: number
  kind: 'sold' | 'clash'
  at: number
}

// The answer to a request of this page.
export interface Result {
  want: number
  seat: number
  ok: boolean
  reason: Reason
  category: string
  price: number
  at: number
}

// What the replies record of one event: each sold seat's buyer, and the counts.
export interface Tally {
  owner: Map<number, string>
  price: Map<number, number> // what each sold seat sold for
  nreply: number
  nrefused: number
  ndouble: number // replies that sold a seat a reply had already sold
}

const NO_TALLY: Tally = { owner: new Map(), price: new Map(), nreply: 0, nrefused: 0, ndouble: 0 }

export type ServiceStatus = 'connecting' | 'waiting' | 'live' | 'offline' | 'failed'

// The URL of the gateway that serves this page: the page's own origin, at
// /.well-known/x2, which the dev server or Caddy relays.
export function SameOriginGw(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/.well-known/x2`
}

// The account this browser buys under: fan- and five letters, kept in local storage, so the
// seats it bought stay its own across visits.  It stands in for the accounts to come; anyone may
// write a request under any name.
function Account(): string {
  const key = 'x2tix.account'
  let ret = localStorage.getItem(key) ?? ''
  if (!/^fan-[a-z0-9]{5}$/.test(ret)) {
    ret = `${FAN_PREFIX}${Math.random().toString(36).slice(2, 7).padEnd(5, '0')}`
    localStorage.setItem(key, ret)
  }
  return ret
}

export class Service {
  readonly client: Client
  // the account this page buys under, which its replies name back
  readonly name = Account()
  // the event the address names; '' on the home page, which follows no one event
  readonly wanted: string
  events = new Map<string, Event>() // the catalog's latest version of each event
  event: Event | null = null // the event the page follows
  #sales = new Map<string, Tally>() // what the replies record, by event, whether followed or not
  waiting = new Map<bigint, { want: number; sent: number }>() // this page's requests, by nonce
  results: Result[] = [] // this page's answers, newest first
  flashes: Flash[] = []
  status: ServiceStatus = 'connecting'
  why = ''
  #writer: Writer | null = null
  #reads: { read: StreamRead; take: (payload: Uint8Array, pos: bigint) => void }[] = []
  #joining = false
  #liveFrom = TAIL // the reply stream's eof when the read opened; below it is the past
  #nonce = BigInt(Date.now()) * 1000n
  #listeners: Array<() => void> = []

  // The page's view of the box office, on a Client that dials the gateway GW, following the
  // event WANTED, or the first event on sale when WANTED is ''.
  constructor(gw: string = SameOriginGw(), wanted = '') {
    this.wanted = wanted
    this.client = new Client({ gw, hb: true })
    this.client.on((ev) => this.#event(ev))
  }

  // What the replies record of event ID, whether the page follows it or not.
  tally(id: string): Tally {
    return this.#sales.get(id) ?? NO_TALLY
  }

  // Ask for the best free seat of CATEGORY in the event, N times.
  buyBest(category: string, n = 1) {
    for (let i = 0; i < n; i++) this.#request(0, category)
  }

  // What the replies record of the event the page follows.
  get owner(): Map<number, string> {
    return this.#tally().owner
  }
  get nreply(): number {
    return this.#tally().nreply
  }
  get nrefused(): number {
    return this.#tally().nrefused
  }
  get ndouble(): number {
    return this.#tally().ndouble
  }
  #tally(): Tally {
    return (this.event && this.#sales.get(this.event.id)) || NO_TALLY
  }

  // Call FN after every change of the fields.  Returns the call that stops it.
  onChange(fn: () => void): () => void {
    this.#listeners = [...this.#listeners, fn]
    return () => {
      this.#listeners = this.#listeners.filter((l) => l !== fn)
    }
  }

  // Dial the gateway.  The first login opens the requests for writing and reads the catalog
  // and the replies.
  start() {
    this.client.start()
  }

  // Ask the box office for SEAT of the event, or for the best free seat when SEAT is 0.  The
  // reply arrives on the reply stream, and the page takes it from there.
  buy(seat: number) {
    this.#request(seat, '')
  }

  #request(seat: number, category: string) {
    if (this.#writer && this.event) {
      const nonce = this.#nonce++
      this.waiting.set(nonce, { want: seat, sent: Date.now() })
      this.#publish([BuyRecord({ nonce, event: this.event.id, seat, category, account: this.name })])
      this.#notify()
    }
  }

  // Whether a request of this page has waited more than TIMEOUT_MS before NOW.
  stalledQ(now: number = Date.now()): boolean {
    return [...this.waiting.values()].some((w) => now - w.sent > TIMEOUT_MS)
  }

  // Return the highlights that replies brought since the last call, and forget them.
  drainFlashes(): Flash[] {
    const ret = this.flashes
    this.flashes = []
    return ret
  }

  // The seats this page holds, in seat order.
  mySeats(): number[] {
    return [...this.owner].filter(([, who]) => who === this.name).map(([seat]) => seat).sort((a, b) => a - b)
  }

  // Publish RECORDS on the requests.  After a lost connection the writer reopens the stream
  // and refuses the next publish with ReopenedError, so publish the records again at the
  // reopen's eof.
  #publish(records: Uint8Array[]) {
    this.#writer
      ?.publish(records)
      .catch((e) => (e instanceof ReopenedError ? this.#publish(records) : this.#fail(String(e))))
  }

  // Take one event of the Client.
  #event(ev: ClientEvent) {
    if (ev.kind === 'authok' && !this.#joining && !this.#writer) {
      this.#joining = true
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

  // Join, and when the gateway refuses an open, as it does for a stream that does not exist
  // yet, wait RETRY_MS and ask again.  scripts/setup.sh makes the streams.
  #tryJoin() {
    this.#join().catch((e) => {
      if (this.status !== 'failed') {
        this.status = 'waiting'
        this.why = String(e instanceof Error ? e.message : e)
        this.#notify()
        setTimeout(() => this.#tryJoin(), RETRY_MS)
      }
    })
  }

  // Read stream NAME from its first record on, following the tail, handing each record to TAKE.
  // OPENED hears the stream's eof when the read opened.
  #follow(name: string, take: (payload: Uint8Array, pos: bigint) => void, opened: (eof: bigint) => void = () => {}) {
    const read = readStream(
      this.client,
      name,
      (o) => {
        opened(o.eof)
        return [o.beg, TAIL]
      },
      new FetchFlags(),
      (ref: Refusal) => this.#fail(`the client refused the read of ${name}, why ${ref.why}`),
    )
    this.#reads.push({ read, take })
  }

  // Open the requests for writing, and read the catalog and the replies from the first,
  // following the tail.  The reply stream's eof at the open divides its past from the replies
  // that arrive live.  A refused read fails the page at once, and the failure stands.
  async #join() {
    this.#writer = await openWriter(this.client, REQ_PATH, 'lane')
    this.#follow(CATALOG_PATH, (p) => this.#takeEvent(p))
    this.#follow(REPLY_PATH, (p, pos) => this.#takeReply(p, pos, Date.now()), (eof) => (this.#liveFrom = eof))
    if (this.status !== 'failed') {
      this.status = 'live'
      this.why = ''
      this.#notify()
    }
  }

  // Take a version of an event from the catalog.  The page follows the event the address
  // names, or else the first on sale it meets.
  #takeEvent(payload: Uint8Array) {
    const ev = EventOf(payload)?.event
    if (!ev) return
    this.events.set(ev.id, ev)
    if (this.wanted && ev.id === this.wanted) {
      this.event = ev
    }
  }

  // Highlight SEAT as KIND at NOW, keeping only the newest MAX_FLASH, since a hidden tab draws
  // no frame to take them.
  #flash(seat: number, kind: Flash['kind'], now: number) {
    this.flashes.push({ seat, kind, at: now })
    if (this.flashes.length > MAX_FLASH) {
      this.flashes.shift()
    }
  }

  // Take one record of the replies, PAYLOAD, at position POS, read at NOW, into the tally of its
  // event; the catalog may name the event after its replies arrive.  A record that is no reply
  // is passed over.  Only a reply of the followed event at or past the open's eof highlights its
  // seat: the past draws the hall without a burst of flashes.
  #takeReply(payload: Uint8Array, pos: bigint, now: number) {
    const msg = SoldOf(payload)
    if (!msg) return
    let t = this.#sales.get(msg.event)
    if (!t) {
      t = { owner: new Map(), price: new Map(), nreply: 0, nrefused: 0, ndouble: 0 }
      this.#sales.set(msg.event, t)
    }
    const live = pos >= this.#liveFrom && msg.event === this.event?.id
    t.nreply++
    if (msg.ok && t.owner.has(msg.seat)) {
      t.ndouble++
    } else if (msg.ok) {
      t.owner.set(msg.seat, msg.account)
      t.price.set(msg.seat, msg.price)
      if (live) this.#flash(msg.seat, 'sold', now)
    } else {
      t.nrefused++
      if (live && msg.want > 0) this.#flash(msg.want, 'clash', now)
    }
    if (msg.account === this.name && this.waiting.has(msg.nonce)) {
      this.waiting.delete(msg.nonce)
      this.results.unshift({ want: msg.want, seat: msg.seat, ok: msg.ok, reason: msg.reason, category: msg.category, price: msg.price, at: now })
    }
  }

  // Fail the page for WHY; the first failure stands.
  #fail(why: string) {
    if (this.status !== 'failed') {
      this.status = 'failed'
      this.why = why
      this.#notify()
    }
  }

  #notify() {
    for (const fn of this.#listeners) {
      fn()
    }
  }
}
