// The front's book of orders, apart from the network: what each order holds and how it stands,
// from the holds the front writes and the box office's answers.
//
// The front reads its own holds (HoldMsg, on the request stream) for an order's buyer: its
// device and its contact, a keyed hash of its email; and the box office's answers (HeldMsg,
// OrderMsg, on the reply stream) for the seats an order holds and whether it was confirmed or
// released.  A start reads both streams from their start, so the book survives a restart.  From
// the book the front takes the seats a buyer has in an event, held or bought, which its limit
// caps, the holds whose time ran out, which it releases, and whether a ticket is good.
//
// The streams are public, so an order's id and device prove nothing.  The front proves an
// order's buyer by the order's claim and a ticket by its code, both made with the front's key.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { HeldOf, HoldOf, OrderOf, type HoldMsg } from '../src/tixmsg'

export const MAX_PER_BUYER = 6 // seats a buyer may have in one event, held and bought together

export interface FrontOrder {
  id: string
  event: string
  account: string // the buyer's device
  contact: string // the keyed hash of the buyer's email
  seats: { seat: number; category: string; price: number }[]
  state: 'held' | 'confirmed' | 'released'
  expires: number
  why: string // what settled it: paid, expired, cancelled
}

// The contact of EMAIL: a keyed hash, which names one buyer on the public streams and from which
// no one without KEY learns the email.
export function Contact(key: string, email: string): string {
  return createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex').slice(0, 24)
}

const Mac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex')

// Whether texts A and B are equal, in a time that tells nothing of where they differ.
export function SameText(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// The claim of ORDER: the secret that proves a caller is the order's buyer.  The front gives it
// in its answer to the hold alone; the streams name the order, never its claim.
export function Claim(key: string, order: string): string {
  return Mac(key, `claim\n${order}`).slice(0, 32)
}

// A ticket: the code of SEAT of EVENT sold to ORDER, <event>.<seat>.<order>.<signature>; the
// signature is 80 bits of a keyed hash, which no one without KEY forges.
export interface Ticket {
  event: string
  seat: number
  order: string
}
export function TicketCode(key: string, t: Ticket): string {
  const body = `${t.event}.${t.seat}.${t.order}`
  return `${body}.${Mac(key, `ticket\n${body}`).slice(0, 20)}`
}
// The ticket CODE names, or null when CODE is malformed or KEY did not sign it.
export function ReadTicket(key: string, code: string): Ticket | null {
  const m = /^([a-z0-9][a-z0-9-]{0,39})\.([1-9][0-9]{0,5})\.(o[0-9a-f]{16})\.[0-9a-f]{20}$/.exec(code)
  if (!m) return null
  const t = { event: m[1], seat: Number(m[2]), order: m[3] }
  return SameText(TicketCode(key, t), code) ? t : null
}

// The answer to a ticket's check: good, with the seat it admits to, or the reason it is not.
export type Checked = ({ ok: true } & Ticket & { category: string; price: number }) | { ok: false; why: string }

export class OrderBook {
  orders = new Map<string, FrontOrder>()

  #order(h: Pick<HoldMsg, 'order' | 'event' | 'account' | 'contact' | 'expires'>): FrontOrder {
    let o = this.orders.get(h.order)
    if (!o) {
      o = { id: h.order, event: h.event, account: h.account, contact: h.contact, seats: [], state: 'held', expires: h.expires, why: '' }
      this.orders.set(h.order, o)
    }
    return o
  }

  // Take record PAYLOAD of the request stream: a hold names its order's buyer.
  request(payload: Uint8Array) {
    const h = HoldOf(payload)
    if (h) this.#order(h)
  }

  // Take record PAYLOAD of the reply stream: a held seat joins its order; a settle moves it.
  reply(payload: Uint8Array) {
    const held = HeldOf(payload)
    if (held?.ok) {
      this.#order({ ...held, contact: this.orders.get(held.order)?.contact ?? '' }).seats.push({ seat: held.seat, category: held.category, price: held.price })
      return
    }
    const o = OrderOf(payload)
    const order = o?.ok ? this.orders.get(o.order) : undefined
    if (o && order) {
      order.state = o.action === 'confirm' ? 'confirmed' : 'released'
      order.why = o.why
    }
  }

  // The seats the buyer of ACCOUNT or of CONTACT has in EVENT, held or bought: the larger count of
  // the two, since a robot may change either.
  have(event: string, account: string, contact: string): number {
    let byAccount = 0, byContact = 0
    for (const o of this.orders.values()) {
      if (o.event !== event || o.state === 'released') continue
      if (o.account === account) byAccount += o.seats.length
      if (contact && o.contact === contact) byContact += o.seats.length
    }
    return Math.max(byAccount, byContact)
  }

  // Check ticket CODE: KEY signed it, and its order still holds its seat, paid.
  check(key: string, code: string): Checked {
    const t = ReadTicket(key, code)
    if (!t) return { ok: false, why: 'not a ticket of this box office' }
    const o = this.orders.get(t.order)
    const s = o?.event === t.event ? o.seats.find((x) => x.seat === t.seat) : undefined
    if (!o || !s) return { ok: false, why: 'no such ticket' }
    if (o.state === 'held') return { ok: false, why: 'the order is not paid' }
    if (o.state === 'released') return { ok: false, why: `the order was released (${o.why})` }
    return { ok: true, ...t, category: s.category, price: s.price }
  }

  // The orders that hold seats past their time at NOW.
  expired(now: number): FrontOrder[] {
    return [...this.orders.values()].filter((o) => o.state === 'held' && o.seats.length > 0 && o.expires <= now)
  }
}
