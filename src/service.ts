// Copyright (C) 2026 AlgoX2 Corp
//
// License: Apache
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// From x2 ts/samp_tix/src/service.ts (SDK 0.2.1).
//

// The box office as the page knows it, and the page as one of its buyers.
//
// A buyer asks for a seat by writing a request (tixmsg.ts) to /public/tix/req:
// a seat number, or 0 for the best free seat, the buyer's name and a nonce.
// The box office (office/) reads the requests in the order the stream holds them and sells
// each seat to the first request that names it free.  It writes one
// reply per request to /public/tix/reply: the seat sold, or
// ok:N with seat 0 when the seat is taken or the hall is sold out.
//
// The page reads every reply from the first and follows the tail, so it draws
// the whole hall however late it opens.  It counts the sales itself: a seat
// that two replies sell is a seat sold twice, which the box office promises
// never happens, and the page shows the count so a watcher can check.  The page
// picks its own replies out by its name and nonce.  A reset, which the box
// office echoes among the replies as a new sale opens, empties the hall and
// the counts, so the page shows the sale since the last reset.
//
// The page runs on the JavaScript event loop.  Its fields change only in its
// listener on the Client and in its calls, and each listener notifies the view
// through onChange.
import * as x2 from '../vendor/x2sdk/gen/x2_gen'
import { CrashOf, CrashRecord, ReplyOf, ReqRecord, ResetOf, ResetRecord, type ReplyMsg } from './tixmsg'
import { Client, MessagesOf, TAIL, type ClientEvent, type Refusal } from '../vendor/x2sdk/lib_x2cli/client'
import { readStream, type StreamRead } from '../vendor/x2sdk/lib_x2cli/reader'
import { openWriter, ReopenedError, type Writer } from '../vendor/x2sdk/lib_x2cli/writer'

export const REQ_PATH = '/public/tix/req'
export const REPLY_PATH = '/public/tix/reply'
export const CTL_PATH = '/public/tix/ctl'
// how long the page waits after a refused open before it asks again
const RETRY_MS = 3000
// how long a request waits for its reply before the page says the box office is down
const TIMEOUT_MS = 5000
// the most highlights the page keeps for the view to draw
const MAX_FLASH = 200
// the name prefix of a buyer on this page; any other buyer is a robot
export const FAN_PREFIX = 'fan-'

// A seat drawn with a short highlight: SOLD when a reply sold it, CLASH when a
// reply refused a request for it.  AT is when the page read the reply, in ms of
// the page's clock.
export interface Flash {
  seat: number
  kind: 'sold' | 'clash'
  at: number
}

// The answer to one request of this page: the seat it asked for (WANT, 0 for
// the best free seat), the SEAT it got, 0 when refused, and whether it got one.
export interface Result {
  want: number
  seat: number
  ok: boolean
  at: number
}

// A record of the replies, as onReply hands it on.
export type ReplyEvent = { kind: 'reply'; msg: ReplyMsg } | { kind: 'reset' } | { kind: 'crash' }

export type ServiceStatus = 'connecting' | 'waiting' | 'live' | 'offline' | 'failed'

// The URL of the gateway that serves this page: the page's own origin, at
// /.well-known/x2, which the dev server or x2ui's nginx relays.
export function SameOriginGw(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/.well-known/x2`
}

// The record frame of the request of CLIENT with NONCE for SEAT.
function RequestRecord(seat: number, client: string, nonce: bigint): Uint8Array {
  return ReqRecord({ nonce, seat, client })
}

export class Service {
  readonly client: Client
  // the name this page buys under, which its replies name back
  readonly name = `${FAN_PREFIX}${Math.random().toString(36).slice(2, 7)}`
  owner = new Map<number, string>() // each sold seat's buyer
  nreply = 0
  nrefused = 0
  ndouble = 0 // replies that sold a seat a reply had already sold
  waiting = new Map<bigint, { want: number; sent: number }>() // this page's requests, by nonce
  results: Result[] = [] // this page's answers, newest first
  flashes: Flash[] = []
  status: ServiceStatus = 'connecting'
  why = ''
  #writer: Writer | null = null
  #reply: StreamRead | null = null
  #joining = false
  #liveFrom = TAIL // the reply stream's eof when the read opened; below it is the past
  #nonce = BigInt(Date.now()) * 1000n
  #listeners: Array<() => void> = []
  #replyListeners: Array<(ev: ReplyEvent, pos: bigint, live: boolean) => void> = []
  // operator mode: the page signs in with an operator's token and may write resets
  readonly operator: boolean
  ctlReady = false // the control stream is open for writing
  ctlWhy = '' // why the control stream did not open, for the operator to read
  #ctl: Writer | null = null

  // The page's view of the box office, on a Client that dials the gateway GW.  With TOKEN the
  // page signs in as the operator that token names, and opens the control stream as well.
  constructor(gw: string = SameOriginGw(), token = '') {
    this.operator = token !== ''
    this.client = new Client({ gw, hb: true, ...(token ? { token } : {}) })
    this.client.on((ev) => this.#event(ev))
  }

  // Call FN with each record of the replies as the page reads it: a reply, a reset's echo or a
  // crash's, its position, and whether it arrived live.  Returns the call that stops it.
  onReply(fn: (ev: ReplyEvent, pos: bigint, live: boolean) => void): () => void {
    this.#replyListeners = [...this.#replyListeners, fn]
    return () => {
      this.#replyListeners = this.#replyListeners.filter((l) => l !== fn)
    }
  }

  // Open a new sale: write a reset to the control stream, which the box office frees every seat
  // on and echoes among the replies.  Rejects when the page is no operator's or the stream
  // did not open for writing.
  async reset(): Promise<bigint> {
    if (!this.#ctl) {
      throw new Error(this.ctlWhy || 'the control stream is not open for writing')
    }
    const nonce = this.#nonce++
    await this.#ctl.publish([ResetRecord({ nonce, client: 'ops' })])
    return nonce
  }

  // Crash the box office, for the demo: write a crash to the control stream.  The box office
  // echoes it among the replies and kills itself; systemd starts it again.
  async crash(): Promise<bigint> {
    if (!this.#ctl) {
      throw new Error(this.ctlWhy || 'the control stream is not open for writing')
    }
    const nonce = this.#nonce++
    await this.#ctl.publish([CrashRecord({ nonce, client: 'ops' })])
    return nonce
  }

  // Send N robots for the best free seat, RATE a second, named CLIENT followed by their number;
  // each request goes on the request stream as a fan's does.  Calls SENT after each one, and
  // stops early when SIGNAL aborts.  Settles with the number sent.
  async robots(n: number, rate: number, client: string, sent: (i: number) => void, signal: AbortSignal): Promise<number> {
    let ret = 0
    const start = Date.now()
    while (ret < n && !signal.aborted && this.#writer) {
      const nonce = BigInt(ret + 1)
      await this.#writer.publish([ReqRecord({ nonce, seat: 0, client: `${client}${ret + 1}` })])
      ret++
      sent(ret)
      const due = start + (ret * 1000) / rate - Date.now()
      if (due > 0) {
        await new Promise((r) => setTimeout(r, due))
      }
    }
    return ret
  }

  // Call FN after every change of the fields.  Returns the call that stops it.
  onChange(fn: () => void): () => void {
    this.#listeners = [...this.#listeners, fn]
    return () => {
      this.#listeners = this.#listeners.filter((l) => l !== fn)
    }
  }

  // Dial the gateway.  The first login opens the requests for writing and
  // reads the replies.
  start() {
    this.client.start()
  }

  // Ask the box office for SEAT, or for the best free seat when SEAT is 0.
  // The reply arrives on the reply stream, and the page takes it from there.
  buy(seat: number) {
    if (this.#writer) {
      const nonce = this.#nonce++
      this.waiting.set(nonce, { want: seat, sent: Date.now() })
      this.#publish([RequestRecord(seat, this.name, nonce)])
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

  // Publish RECORDS on the requests.  After a lost connection the writer
  // reopens the stream and refuses the next publish with ReopenedError, so
  // publish the records again at the reopen's eof.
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
    } else if (ev.kind === 'records' && this.#replySid(ev.rid) !== null) {
      const now = Date.now()
      for (const m of MessagesOf(ev, this.#replySid(ev.rid))) {
        this.#take(m.payload, m.pos, now)
      }
      this.#notify()
    } else if (ev.kind === 'disconnected' && this.status === 'live') {
      this.status = 'offline'
      this.#notify()
    } else if (ev.kind === 'ended') {
      this.#fail(`the client ended, reason ${ev.reason}`)
    }
  }

  // The stream id of the reply stream when RID is its fetch, or null.
  #replySid(rid: bigint): bigint | null {
    let ret: bigint | null = null
    for (const [sid, fetch] of this.#reply?.fetches ?? []) {
      if (fetch === rid) {
        ret = sid
      }
    }
    return ret
  }

  // Join, and when the gateway refuses an open, as it does for a stream that
  // does not exist yet, wait RETRY_MS and ask again.  scripts/setup.sh makes
  // the streams, and anyone may write the requests.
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

  // Open the requests for writing, and read the replies from the first,
  // following the tail.  The reply stream's eof at the open divides its past
  // from the replies that arrive live.  A refused read fails the page at once,
  // inside readStream, and the failure stands.
  async #join() {
    this.#writer = await openWriter(this.client, REQ_PATH, 'lane')
    this.#reply = readStream(
      this.client,
      REPLY_PATH,
      (o) => {
        this.#liveFrom = o.eof
        return [o.beg, TAIL]
      },
      new x2.FetchFlags(),
      (ref: Refusal) => this.#fail(`the client refused the read, why ${ref.why}`),
    )
    if (this.status !== 'failed') {
      this.status = 'live'
      this.why = ''
      this.#notify()
    }
    if (this.operator && !this.#ctl) {
      openWriter(this.client, CTL_PATH, 'lane')
        .then((w) => {
          this.#ctl = w
          this.ctlReady = true
          this.ctlWhy = ''
          this.#notify()
        })
        .catch((e) => {
          this.ctlWhy = `the control stream did not open for writing: ${e instanceof Error ? e.message : e}`
          this.#notify()
        })
    }
  }

  // Highlight SEAT as KIND at NOW, keeping only the newest MAX_FLASH, since a
  // hidden tab draws no frame to take them.
  #flash(seat: number, kind: Flash['kind'], now: number) {
    this.flashes.push({ seat, kind, at: now })
    if (this.flashes.length > MAX_FLASH) {
      this.flashes.shift()
    }
  }

  // Take one record of the replies, PAYLOAD, at position POS, read at NOW.  A
  // reset empties the hall and the counts.  A record that is neither, such as a
  // time marker, is passed over.  Only a reply at or past the open's eof
  // highlights its seat: the past draws the hall without a burst of flashes.
  #take(payload: Uint8Array, pos: bigint, now: number) {
    const live = pos >= this.#liveFrom
    const msg = ReplyOf(payload)
    const ev: ReplyEvent | null = msg ? { kind: 'reply', msg } : ResetOf(payload) ? { kind: 'reset' } : CrashOf(payload) ? { kind: 'crash' } : null
    if (ev) {
      for (const fn of this.#replyListeners) {
        fn(ev, pos, live)
      }
    }
    if (ResetOf(payload)) {
      this.owner = new Map()
      this.nreply = 0
      this.nrefused = 0
      this.ndouble = 0
      this.results = []
      this.flashes = []
    } else if (msg) {
      this.nreply++
      if (msg.ok && this.owner.has(msg.seat)) {
        this.ndouble++
      } else if (msg.ok) {
        this.owner.set(msg.seat, msg.client)
        if (live) {
          this.#flash(msg.seat, 'sold', now)
        }
      } else {
        this.nrefused++
        if (live && msg.want > 0) {
          this.#flash(msg.want, 'clash', now)
        }
      }
      if (msg.client === this.name && this.waiting.has(msg.nonce)) {
        this.waiting.delete(msg.nonce)
        this.results.unshift({ want: msg.want, seat: msg.seat, ok: msg.ok, at: now })
      }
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
