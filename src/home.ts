// The buyers' home page: the events they can buy seats for, soonest first.
//
// It lists each event on sale, and each paused one, which will sell again; a draft, a closed
// sale and an event the operator archived it leaves out.  A card gives the event's kind,
// title, date and venue, the lowest price of a category with free seats, and the seats left,
// which the page counts from the catalog and the replies (service.ts).  A card leads to the
// event's page.

import { SeatCategories, type Event } from './model'
import type { Service } from './service'

const KIND_ICON: Record<string, string> = { concert: '♪', match: '⚽', theatre: '🎭', other: '★' }

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const ret = document.createElement(tag)
  if (cls) ret.className = cls
  ret.append(...kids)
  return ret
}

// The link to the buyer's orders, at the right of a page's header.
export function OrdersLink(): HTMLAnchorElement {
  const ret = h('a', 'orders-link', 'My orders')
  ret.setAttribute('href', '?orders')
  return ret
}

// The seats of EV on sale, the free ones among them, and the lowest price of a category with a
// free seat, from TALLY's owners.
export function Availability(ev: Event, owner: Map<number, string>): { cap: number; left: number; from: number | null } {
  let cap = 0
  let left = 0
  let from: number | null = null
  SeatCategories(ev).forEach((c, i) => {
    if (!c) return
    cap++
    if (!owner.has(i + 1)) {
      left++
      from = from === null ? c.price : Math.min(from, c.price)
    }
  })
  return { cap, left, from }
}

// The date of EV as a buyer reads it: Thu 31 Dec 2026, 20:00.
export function WhenText(ev: Event): string {
  const d = new Date(ev.date)
  if (Number.isNaN(d.getTime())) return ev.date
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, ${ev.date.slice(11, 16)}`
}

export class HomeView {
  readonly #svc: Service
  readonly #list: HTMLElement
  readonly #status: HTMLElement
  #frame = 0

  constructor(root: HTMLElement, svc: Service) {
    this.#svc = svc
    this.#status = h('span', 'status')
    this.#list = h('div', 'event-cards')
    root.append(
      h('header', 'head', h('div', 'title', h('span', 'artist', 'x2-tix'), h('span', 'venue', 'Tickets')), OrdersLink(), this.#status),
      h('h2', 'section-title', 'On sale'),
      this.#list,
    )
    document.title = 'x2-tix: tickets'
    svc.onChange(() => this.#schedule())
    this.#schedule()
  }

  #schedule() {
    if (!this.#frame) {
      this.#frame = requestAnimationFrame(() => {
        this.#frame = 0
        this.#render()
      })
    }
  }

  #render() {
    const svc = this.#svc
    this.#status.textContent = svc.status === 'live' ? 'live' : `${svc.status}${svc.why ? `: ${svc.why}` : ''}`
    this.#status.className = `status ${svc.status}`
    const events = [...svc.events.values()].filter((e) => !e.archived && (e.state === 'on_sale' || e.state === 'paused')).sort((a, b) => a.date.localeCompare(b.date))
    if (!events.length) {
      this.#list.replaceChildren(h('p', 'empty', svc.status === 'live' ? 'No events on sale right now.' : 'Loading the events…'))
      return
    }
    this.#list.replaceChildren(...events.map((ev) => {
      const a = Availability(ev, svc.tally(ev.id).owner)
      const status = ev.state === 'paused' ? 'Sale paused' : a.left === 0 ? 'Sold out' : `${a.left} of ${a.cap} seats left`
      const card = h('a', `event-card ${ev.state} ${a.left === 0 ? 'soldout' : ''}`,
        h('div', 'ec-kind', `${KIND_ICON[ev.kind] ?? '★'} ${ev.kind}`),
        h('div', 'ec-title', ev.title),
        h('div', 'ec-when', WhenText(ev)),
        h('div', 'ec-venue', ev.venue),
        h('div', 'ec-foot', h('span', 'ec-from', a.from === null ? '' : `from ${a.from} ${ev.currency}`), h('span', 'ec-left', status)),
        h('span', 'ec-go', a.left === 0 || ev.state === 'paused' ? 'View' : 'Choose seats →'))
      card.setAttribute('href', `?event=${encodeURIComponent(ev.id)}`)
      return card
    }))
  }
}
