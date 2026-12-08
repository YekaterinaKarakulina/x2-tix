// The front's book of orders, apart from the network: what each order holds and how it stands,
// from the holds the front writes and the box office's answers.
//
// The front reads its own holds (HoldMsg, on the request stream) for an order's buyer: its
// device and its contact, a keyed hash of its email; and the box office's answers (HeldMsg,
// OrderMsg, on the reply stream) for the seats an order holds and whether it was confirmed or
// released.  A start reads both streams from their start, so the book survives a restart.  From
// the book the front takes the seats a buyer has in an event, held or bought, which its limit
// caps, and the holds whose time ran out, which it releases.

import { createHmac } from 'node:crypto'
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

  // The orders that hold seats past their time at NOW.
  expired(now: number): FrontOrder[] {
    return [...this.orders.values()].filter((o) => o.state === 'held' && o.seats.length > 0 && o.expires <= now)
  }
}
