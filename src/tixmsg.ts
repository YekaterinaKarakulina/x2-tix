// The messages of x2-tix, which the admin page, the buyers' page and the box office write and
// read on the streams under /public/tix.  The app owns them; the SDK carries none of them.
//
// A record is an 8-byte header (the type, then the frame's length, each a little-endian u32)
// and a UTF-8 JSON body whose first key is v, the body's version.  The encoders write the keys
// in a fixed order, so a message's bytes are stable (office/hall.test.ts holds them); a reader
// takes a body of a later v it knows nothing of as no message.  A nonce is a decimal string,
// since JSON carries no 64-bit integer.
//
//   EventMsg  type 2046  /public/tix/catalog  an operator's version of an event, whole
//   BuyMsg    type 2047  /public/tix/req      a buyer asks for a seat of an event
//   SoldMsg   type 2048  /public/tix/reply    the box office answers one BuyMsg
//   StatsMsg  type 2049  /public/tix/stats    the box office's counts of an event, each second
//   HoldMsg   type 2050  /public/tix/req      the front holds a seat for an order, until it settles
//   HeldMsg   type 2051  /public/tix/reply    the box office answers one HoldMsg: the seat held, or why not
//   SettleMsg type 2052  /public/tix/req      the front confirms an order (paid) or releases it
//   OrderMsg  type 2053  /public/tix/reply    the box office answers one SettleMsg
//
// The streams are public: a message names a buyer by account (a device's random id) and, for a
// hold, by contact, a keyed hash of the email the front alone can make; an email never reaches
// a stream.
//
// The streams also hold records of version 1 of the app (types 2041 to 2045, binary), which
// x2sdk 0.2.1's samp_tix and the first box office wrote; no reader takes them now.
//
// NOTE: the type numbers come after those ams of x2 assigned; a tool of a later SDK that prints
// records by type (x2read -format:ssim) may name them after another message.

import type { Event } from './model'

const HDR = 8 // type u32, length u32
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function View(payload: Uint8Array): DataView {
  return new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
}

// The message type of record PAYLOAD, or 0 when it is too short to carry a header.
export function TypeOf(payload: Uint8Array): number {
  return payload.length >= HDR ? View(payload).getUint32(0, true) : 0
}


export const EVENT_TYPE = 2046
export const BUY_TYPE = 2047
export const SOLD_TYPE = 2048
export const STATS_TYPE = 2049
export const HOLD_TYPE = 2050
export const HELD_TYPE = 2051
export const SETTLE_TYPE = 2052
export const ORDER_TYPE = 2053

export type Reason = 'ok' | 'taken' | 'not_for_sale' | 'sold_out' | 'not_on_sale' | 'no_such_event' | 'no_such_order' | 'settled'

export interface EventMsg {
  by: string // the operator who wrote this version
  at: number // when, milliseconds since 1970; 0 in a record written before the field
  event: Event
}

export interface BuyMsg {
  nonce: bigint // the number the buyer picks to find its answer
  event: string // the event's id
  seat: number // the seat asked for; 0 asks for the best free seat
  category: string // with seat 0, the category to take the best free seat of; '' for any
  account: string // the buyer
}

export interface SoldMsg {
  nonce: bigint // the nonce of the BuyMsg this answers
  event: string
  want: number // the seat the BuyMsg asked for
  seat: number // the seat sold; 0 when refused
  ok: boolean
  reason: Reason
  category: string // the category of the seat sold; ''
  price: number // what the seat sold for, in the event's currency; 0 when refused
  account: string
}

export interface CategoryStats {
  id: string
  cap: number // seats of the category on sale
  sold: number
  revenue: number
}

export interface StatsMsg {
  at: number // when the box office took the counts, milliseconds since 1970
  event: string
  state: string // the event's sale state
  cap: number
  sold: number
  revenue: number
  held: number // seats held for orders not settled yet
  refused: number // requests of the event the box office refused since it started
  requests: number // requests of the event the box office answered since it started
  started: number // when this box office started, milliseconds since 1970: a crash moves it
  categories: CategoryStats[]
}

function JsonFrame(type: number, body: unknown): Uint8Array {
  const json = encoder.encode(JSON.stringify(body))
  const ret = new Uint8Array(HDR + json.length)
  const v = View(ret)
  v.setUint32(0, type, true)
  v.setUint32(4, ret.length, true)
  ret.set(json, HDR)
  return ret
}

// The body of record PAYLOAD when its header names TYPE and its version is 1, or null.
function JsonOf(payload: Uint8Array, type: number): Record<string, unknown> | null {
  if (TypeOf(payload) !== type) return null
  const end = Math.min(View(payload).getUint32(4, true), payload.length)
  try {
    const body = JSON.parse(decoder.decode(payload.subarray(HDR, end)))
    return body && body.v === 1 ? body : null
  } catch {
    return null
  }
}

export function EventRecord(m: EventMsg): Uint8Array {
  return JsonFrame(EVENT_TYPE, { v: 1, by: m.by, at: m.at, event: m.event })
}

export function BuyRecord(m: BuyMsg): Uint8Array {
  return JsonFrame(BUY_TYPE, { v: 1, nonce: String(m.nonce), event: m.event, seat: m.seat, category: m.category, account: m.account })
}

export function SoldRecord(m: SoldMsg): Uint8Array {
  return JsonFrame(SOLD_TYPE, {
    v: 1, nonce: String(m.nonce), event: m.event, want: m.want, seat: m.seat, ok: m.ok,
    reason: m.reason, category: m.category, price: m.price, account: m.account,
  })
}

export function StatsRecord(m: StatsMsg): Uint8Array {
  return JsonFrame(STATS_TYPE, {
    v: 1, at: m.at, event: m.event, state: m.state, cap: m.cap, sold: m.sold, revenue: m.revenue,
    held: m.held, refused: m.refused, requests: m.requests, started: m.started,
    categories: m.categories.map((c) => ({ id: c.id, cap: c.cap, sold: c.sold, revenue: c.revenue })),
  })
}

export function EventOf(payload: Uint8Array): EventMsg | null {
  const b = JsonOf(payload, EVENT_TYPE)
  return b && typeof b.by === 'string' && b.event && typeof b.event === 'object' ? { by: b.by, at: Number(b.at ?? 0), event: b.event as Event } : null
}

export function BuyOf(payload: Uint8Array): BuyMsg | null {
  const b = JsonOf(payload, BUY_TYPE)
  if (!b || typeof b.nonce !== 'string' || !/^\d+$/.test(b.nonce) || typeof b.event !== 'string' || !Number.isInteger(b.seat) || typeof b.account !== 'string') {
    return null
  }
  return { nonce: BigInt(b.nonce), event: b.event, seat: b.seat as number, category: typeof b.category === 'string' ? b.category : '', account: b.account }
}

export function SoldOf(payload: Uint8Array): SoldMsg | null {
  const b = JsonOf(payload, SOLD_TYPE)
  if (!b || typeof b.nonce !== 'string' || !/^\d+$/.test(b.nonce)) return null
  return {
    nonce: BigInt(b.nonce), event: String(b.event), want: Number(b.want), seat: Number(b.seat), ok: b.ok === true,
    reason: b.reason as Reason, category: String(b.category ?? ''), price: Number(b.price ?? 0), account: String(b.account),
  }
}

export function StatsOf(payload: Uint8Array): StatsMsg | null {
  const b = JsonOf(payload, STATS_TYPE)
  if (!b || typeof b.event !== 'string' || !Array.isArray(b.categories)) return null
  const n = (x: unknown) => Number(x ?? 0)
  return {
    at: n(b.at), event: b.event, state: String(b.state), cap: n(b.cap), sold: n(b.sold), revenue: n(b.revenue),
    held: n(b.held), refused: n(b.refused), requests: n(b.requests), started: n(b.started),
    categories: (b.categories as Record<string, unknown>[]).map((c) => ({ id: String(c.id), cap: n(c.cap), sold: n(c.sold), revenue: n(c.revenue) })),
  }
}

export interface HoldMsg {
  nonce: bigint
  order: string // the order the seat goes to: the front's id for it
  event: string
  seat: number // 0 asks for the best free seat
  category: string // with seat 0, the category to take the best free seat of; '' for any
  account: string // the buyer's device
  contact: string // a keyed hash of the buyer's email; '' when none
  expires: number // when the front releases the order unpaid, milliseconds since 1970
}

export interface HeldMsg {
  nonce: bigint
  order: string
  event: string
  want: number
  seat: number // the seat held; 0 when refused
  ok: boolean
  reason: Reason
  category: string
  price: number
  account: string
  expires: number
}

export type Action = 'confirm' | 'release'

export interface SettleMsg {
  nonce: bigint
  order: string
  event: string
  action: Action // confirm: the order is paid, its seats sold; release: its seats go back on sale
  why: string // what settled it: paid, expired, cancelled, failed
}

export interface OrderMsg {
  nonce: bigint
  order: string
  event: string
  action: Action
  ok: boolean
  reason: Reason // ok, or no_such_order, or settled when the order settled before
  seats: number[] // the seats the action moved
  why: string
}

const big = (x: unknown) => (typeof x === 'string' && /^\d+$/.test(x) ? BigInt(x) : null)

export function HoldRecord(m: HoldMsg): Uint8Array {
  return JsonFrame(HOLD_TYPE, {
    v: 1, nonce: String(m.nonce), order: m.order, event: m.event, seat: m.seat, category: m.category,
    account: m.account, contact: m.contact, expires: m.expires,
  })
}

export function HeldRecord(m: HeldMsg): Uint8Array {
  return JsonFrame(HELD_TYPE, {
    v: 1, nonce: String(m.nonce), order: m.order, event: m.event, want: m.want, seat: m.seat, ok: m.ok,
    reason: m.reason, category: m.category, price: m.price, account: m.account, expires: m.expires,
  })
}

export function SettleRecord(m: SettleMsg): Uint8Array {
  return JsonFrame(SETTLE_TYPE, { v: 1, nonce: String(m.nonce), order: m.order, event: m.event, action: m.action, why: m.why })
}

export function OrderRecord(m: OrderMsg): Uint8Array {
  return JsonFrame(ORDER_TYPE, {
    v: 1, nonce: String(m.nonce), order: m.order, event: m.event, action: m.action, ok: m.ok,
    reason: m.reason, seats: m.seats, why: m.why,
  })
}

export function HoldOf(payload: Uint8Array): HoldMsg | null {
  const b = JsonOf(payload, HOLD_TYPE)
  const nonce = b && big(b.nonce)
  if (!b || nonce === null || typeof b.order !== 'string' || typeof b.event !== 'string' || !Number.isInteger(b.seat) || typeof b.account !== 'string') return null
  return {
    nonce, order: b.order, event: b.event, seat: b.seat as number, category: typeof b.category === 'string' ? b.category : '',
    account: b.account, contact: typeof b.contact === 'string' ? b.contact : '', expires: Number(b.expires ?? 0),
  }
}

export function HeldOf(payload: Uint8Array): HeldMsg | null {
  const b = JsonOf(payload, HELD_TYPE)
  const nonce = b && big(b.nonce)
  if (!b || nonce === null || typeof b.order !== 'string') return null
  return {
    nonce, order: b.order, event: String(b.event), want: Number(b.want), seat: Number(b.seat), ok: b.ok === true,
    reason: b.reason as Reason, category: String(b.category ?? ''), price: Number(b.price ?? 0), account: String(b.account),
    expires: Number(b.expires ?? 0),
  }
}

export function SettleOf(payload: Uint8Array): SettleMsg | null {
  const b = JsonOf(payload, SETTLE_TYPE)
  const nonce = b && big(b.nonce)
  if (!b || nonce === null || typeof b.order !== 'string' || typeof b.event !== 'string' || (b.action !== 'confirm' && b.action !== 'release')) return null
  return { nonce, order: b.order, event: b.event, action: b.action, why: String(b.why ?? '') }
}

export function OrderOf(payload: Uint8Array): OrderMsg | null {
  const b = JsonOf(payload, ORDER_TYPE)
  const nonce = b && big(b.nonce)
  if (!b || nonce === null || typeof b.order !== 'string' || (b.action !== 'confirm' && b.action !== 'release')) return null
  return {
    nonce, order: b.order, event: String(b.event), action: b.action, ok: b.ok === true, reason: b.reason as Reason,
    seats: Array.isArray(b.seats) ? (b.seats as unknown[]).map(Number) : [], why: String(b.why ?? ''),
  }
}
