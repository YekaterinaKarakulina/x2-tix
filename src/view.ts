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
// Grown from x2 ts/samp_tix/src/view.ts (SDK 0.2.1).
//

// The buyers' page of one event: the hall with every free seat in its price category's colour,
// the categories with their prices and seats left, the cart, and the buyer's tickets.
//
// A click on a free seat puts it in the cart, or takes it out, up to MAX_CART seats; Reserve
// asks the front to hold the cart's seats for an order, and Best seat the free seat nearest the
// stage of one category.  The cart's place then shows the order: its seats, total and time
// left, Pay and Cancel, and each seat refused because someone was first; a paid order links to
// its e-tickets (orders.ts).  A seat sold to someone else turns grey, the buyer's own gold.  A
// sale flashes its seat, and a refused request for a named seat pulses it red, so two buyers who
// reach for one seat see who was first.  On a narrow screen the whole hall is too small to tap,
// so the first tap zooms into the tapped section and the next one picks.
//
// The view redraws at most once a frame, and touches only the seats whose look changed, since a
// rush brings thousands of replies a second.

import { ARENA, LabelIn, SeatIn, type Geometry, type Section } from './hall'
import { GeometryOf } from './layout'

// The hall the page draws: the event's, once the catalog brings it.
let G: Geometry = ARENA
const SeatLabel = (n: number) => LabelIn(G, n)
const SeatOf = (n: number) => SeatIn(G, n)
import { SeatCategories, type Category, type Event } from './model'
import type { Service } from './service'
import { OrdersLink, WhenText } from './home'

const SVG_NS = 'http://www.w3.org/2000/svg'
const NARROW_PX = 720 // below this width a tap on the whole hall zooms into a section
const MAX_CART = 6

function Svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const ret = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) ret.setAttribute(k, String(v))
  return ret
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const ret = document.createElement(tag)
  if (cls) ret.className = cls
  ret.append(...kids)
  return ret
}

function Btn(text: string, cls: string, onclick: () => void): HTMLButtonElement {
  const b = h('button', cls, text)
  b.addEventListener('click', onclick)
  return b
}

// What a buyer reads for a seat refused for REASON, asked as WANT (0: the best seat).
function RefusalText(want: number, reason: string): string {
  const why: Record<string, string> = {
    taken: 'taken, someone was first', not_for_sale: 'not for sale', sold_out: 'sold out',
    not_on_sale: 'the sale is not open', no_such_event: 'no such event', settled: 'the order closed',
  }
  return `${want > 0 ? SeatLabel(want) : 'Best seat'}: ${why[reason] ?? reason}`
}

// The time left to AT from NOW, as m:ss.
const Left = (at: number, now: number) => {
  const s = Math.max(0, Math.round((at - now) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const STATE_BANNER: Record<string, string> = {
  draft: 'This event is not on sale yet.',
  paused: 'The sale is paused. Seats go back on sale soon.',
  closed: 'The sale of this event is closed.',
}

export class EventView {
  readonly #svc: Service
  readonly #svg: SVGSVGElement
  #pulse: SVGGElement
  #dots: SVGElement[] = []
  #drawn: string[] = []
  #drawnOf: Geometry | null = null // the hall the svg holds
  readonly #status: HTMLElement
  readonly #title: HTMLElement
  readonly #when: HTMLElement
  readonly #banner: HTMLElement
  readonly #legend: HTMLElement
  readonly #cartBox: HTMLElement
  readonly #mine: HTMLElement
  readonly #back: HTMLButtonElement
  #cart: number[] = []
  #busy = '' // what the page waits for from the front: '' when nothing
  #error = '' // the front's last refusal
  #refused: string[] = [] // the seats the last hold did not get, as text
  readonly #email: HTMLInputElement
  #catsOf: Event | null = null
  #cats: (Category | null)[] = []
  #zoom: Section | null = null
  #frame = 0
  #tick = 0

  constructor(root: HTMLElement, svc: Service) {
    this.#svc = svc
    this.#status = h('span', 'status')
    this.#title = h('span', 'artist')
    this.#when = h('span', 'venue')
    const home = h('a', 'home-link', '← All events')
    home.setAttribute('href', './')
    root.append(h('header', 'head', h('div', 'title', home, this.#title, this.#when), OrdersLink(), this.#status))
    this.#banner = h('div', 'banner')
    root.append(this.#banner)

    this.#svg = Svg('svg', { class: 'hall' }) as SVGSVGElement
    this.#pulse = Svg('g', { class: 'pulses' }) as SVGGElement
    this.#svg.addEventListener('click', (ev) => this.#click(ev))
    this.#back = Btn('← Whole hall', 'back', () => this.#setZoom(null))

    this.#email = h('input', 'email')
    this.#email.type = 'email'
    this.#email.placeholder = 'Your email, for the tickets'
    this.#email.value = localStorage.getItem('x2tix.email') ?? ''
    this.#email.addEventListener('input', () => localStorage.setItem('x2tix.email', this.#email.value.trim()))
    this.#legend = h('section', 'side-card')
    this.#cartBox = h('section', 'side-card')
    this.#mine = h('section', 'side-card')
    root.append(h('div', 'buy-layout', h('div', 'hall-col', this.#svg, this.#back), h('aside', 'side', this.#legend, this.#cartBox, this.#mine)))
    svc.onChange(() => this.#schedule())
    this.#schedule()
  }

  // Draw hall G: the stage, the sections and a dot per seat, each to be coloured by #render.
  #drawHall(g: Geometry) {
    G = g
    this.#drawnOf = g
    this.#zoom = null
    this.#svg.setAttribute('viewBox', `0 0 ${g.viewW} ${g.viewH}`)
    const stage = Svg('g', { class: 'stage' })
    stage.append(Svg('rect', { x: g.stage.x, y: g.stage.y, width: g.stage.w, height: g.stage.h, rx: 10 }))
    const stext = Svg('text', { x: g.stage.x + g.stage.w / 2, y: g.stage.y + g.stage.h / 2 + 8, 'text-anchor': 'middle' })
    stext.textContent = 'STAGE'
    stage.append(stext)
    const parts: SVGElement[] = [stage]
    for (const section of g.sections.values()) {
      const sg = Svg('g', { class: 'section' })
      sg.append(Svg('rect', { x: section.x, y: section.y, width: section.w, height: section.h, rx: 6 }))
      const t = Svg('text', { x: section.x + section.w / 2, y: section.y - 8, 'text-anchor': 'middle' })
      t.textContent = section.name === 'Floor' ? 'FLOOR' : section.name
      sg.append(t)
      parts.push(sg)
    }
    const seats = Svg('g', { class: 'seats' })
    this.#dots = []
    this.#drawn = []
    for (const seat of g.seats) {
      const dot = Svg('circle', { cx: seat.x, cy: seat.y, r: seat.r, class: 'seat', 'data-seat': seat.number })
      dot.append(Object.assign(Svg('title', {}), { textContent: SeatLabel(seat.number) }))
      this.#dots.push(dot)
      this.#drawn.push('')
      seats.append(dot)
    }
    this.#pulse = Svg('g', { class: 'pulses' }) as SVGGElement
    this.#svg.replaceChildren(...parts, seats, this.#pulse)
  }

  #schedule() {
    if (!this.#frame) {
      this.#frame = requestAnimationFrame(() => {
        this.#frame = 0
        this.#render()
      })
    }
  }

  #onSale(): boolean {
    return this.#svc.event?.state === 'on_sale'
  }

  // A click on the hall: zoom into a section on a narrow screen, else put a free seat on sale in
  // the cart or take it out.
  #click(ev: MouseEvent) {
    const number = Number((ev.target as Element).getAttribute?.('data-seat') ?? 0)
    const seat = SeatOf(number)
    if (!seat) return
    if (this.#zoom === null && window.innerWidth < NARROW_PX) {
      this.#setZoom(seat.section)
      return
    }
    const i = this.#cart.indexOf(number)
    if (i >= 0) {
      this.#cart.splice(i, 1)
    } else if (this.#onSale() && this.#cats[number - 1] && !this.#svc.owner.has(number) && this.#cart.length < MAX_CART && this.#svc.order?.state !== 'held') {
      this.#cart.push(number)
    }
    this.#schedule()
  }

  #setZoom(section: Section | null) {
    this.#zoom = section
    const pad = 24
    const box = section ? [section.x - pad, section.y - pad * 2, section.w + pad * 2, section.h + pad * 3] : [0, 0, G.viewW, G.viewH]
    this.#svg.setAttribute('viewBox', box.join(' '))
    this.#schedule()
  }

  // Run ACTION, a call to the front, showing BUSY meanwhile and its refusal after.
  async #call(busy: string, action: () => Promise<unknown>) {
    if (this.#busy) return
    this.#busy = busy
    this.#error = ''
    this.#schedule()
    try {
      await action()
    } catch (e) {
      this.#error = e instanceof Error ? e.message : String(e)
    }
    this.#busy = ''
    this.#schedule()
  }

  // Hold WANT for a new order: the seats of the cart, or the best seat of a category.
  #reserve(want: { seats: number[] } | { best: { category: string; n: number } }) {
    const email = this.#email.value.trim()
    if (!email) {
      this.#error = 'Enter your email first: the tickets go there.'
      this.#schedule()
      return
    }
    this.#call('Checking you are not a robot, then holding the seats…', async () => {
      const o = await this.#svc.reserve(want, email)
      this.#refused = (o.refused ?? []).map((r) => RefusalText(r.want, r.reason))
      if ('seats' in want) this.#cart = []
      if (!o.seats.length) this.#error = 'No seat could be held.'
    })
  }

  // The look of seat NUMBER: its class and fill.
  #look(number: number): [string, string] {
    const who = this.#svc.owner.get(number)
    const cat = this.#cats[number - 1]
    if (who === this.#svc.name) return [this.#svc.held.has(number) ? 'seat mine held' : 'seat mine', '']
    if (who !== undefined) return ['seat taken', '']
    if (!cat) return ['seat off', '']
    return [this.#cart.includes(number) ? 'seat avail sel' : 'seat avail', cat.color]
  }

  #render() {
    const svc = this.#svc
    const ev = svc.event
    this.#status.textContent = svc.status === 'live' ? 'live' : `${svc.status}${svc.why ? `: ${svc.why}` : ''}`
    this.#status.className = `status ${svc.status}`
    if (ev !== this.#catsOf) {
      this.#catsOf = ev
      this.#cats = ev ? SeatCategories(ev) : []
      this.#title.textContent = ev ? ev.title : svc.status === 'live' ? 'No such event' : 'Loading…'
      this.#when.textContent = ev ? `${WhenText(ev)} · ${ev.venue}` : ''
      document.title = ev ? `${ev.title}: tickets` : 'x2-tix'
      this.#cart = this.#cart.filter((s) => this.#cats[s - 1])
    }
    const banner = ev ? STATE_BANNER[ev.state] ?? '' : ''
    this.#banner.textContent = banner
    this.#banner.style.display = banner ? '' : 'none'

    // the seats: a seat sold leaves the cart
    this.#cart = this.#cart.filter((s) => !svc.owner.has(s))
    const g = ev ? GeometryOf(ev.layout) : null
    if (g && g !== this.#drawnOf) this.#drawHall(g)
    for (let i = 0; i < this.#dots.length; i++) {
      const [cls, fill] = this.#look(i + 1)
      const key = `${cls}|${fill}`
      if (key !== this.#drawn[i]) {
        this.#drawn[i] = key
        this.#dots[i].setAttribute('class', cls)
        if (fill) this.#dots[i].setAttribute('fill', fill)
        else this.#dots[i].removeAttribute('fill')
      }
    }
    for (const flash of svc.drainFlashes()) {
      const seat = SeatOf(flash.seat)
      if (seat) {
        const pulse = Svg('circle', { cx: seat.x, cy: seat.y, r: seat.r, class: `pulse ${flash.kind}` })
        pulse.addEventListener('animationend', () => pulse.remove())
        this.#pulse.append(pulse)
      }
    }
    this.#back.style.visibility = this.#zoom ? 'visible' : 'hidden'
    if (ev) {
      this.#renderLegend(ev)
      this.#renderCart(ev)
      this.#renderMine(ev)
    }
    // a held order's countdown moves each second
    if (svc.order?.state === 'held' && this.#tick === 0) {
      this.#tick = window.setTimeout(() => {
        this.#tick = 0
        this.#schedule()
      }, 1000)
    }
  }

  #renderLegend(ev: Event) {
    const left = new Map<string, number>()
    this.#cats.forEach((c, i) => {
      if (c && !this.#svc.owner.has(i + 1)) left.set(c.id, (left.get(c.id) ?? 0) + 1)
    })
    const sold = ev.categories.filter((c) => this.#cats.some((x) => x?.id === c.id))
    const rows = sold.map((c) => {
      const n = left.get(c.id) ?? 0
      const best = Btn('Best seat', 'small', () => this.#reserve({ best: { category: c.id, n: 1 } }))
      best.disabled = n === 0 || !this.#onSale() || !!this.#busy || this.#svc.order?.state === 'held'
      const sw = h('i', 'swatch')
      sw.style.background = c.color
      return h('div', 'cat-row', sw, h('span', 'cat-name', c.name), h('span', 'cat-price', `${c.price} ${ev.currency}`),
        h('span', 'cat-left', n ? `${n} left` : 'sold out'), best)
    })
    this.#legend.replaceChildren(h('h3', '', 'Prices'), ...rows,
      h('div', 'keys', h('span', '', h('i', 'swatch taken'), 'sold'), h('span', '', h('i', 'swatch mine'), 'yours')))
  }

  // The cart, or the order it became: held seats, their total, the time left, Pay and Cancel.
  #renderCart(ev: Event) {
    const svc = this.#svc
    const o = svc.order
    const kids: (Node | string)[] = []
    if (o && o.state === 'held') {
      const left = o.expires - Date.now()
      kids.push(h('h3', '', `Your order: ${o.seats.length} seat${o.seats.length > 1 ? 's' : ''} held`),
        h('div', 'cart', ...o.seats.map((x) => h('div', 'cart-row', h('span', '', x.label), h('span', '', `${x.price} ${o.currency}`)))),
        h('div', 'cart-row total', h('span', '', 'Total'), h('span', '', `${o.total} ${o.currency}`)),
        h('p', left > 0 ? 'hold-left' : 'hold-left out', left > 0 ? `Held for you for ${Left(o.expires, Date.now())}` : 'The hold ran out; the seats go back on sale.'))
      const pay = Btn(`Pay ${o.total} ${o.currency} (demo)`, 'buy', () => this.#call('Paying…', () => svc.pay()))
      const cancel = Btn('Cancel', 'small', () => this.#call('Releasing the seats…', () => svc.cancel()))
      pay.disabled = cancel.disabled = !!this.#busy || left <= 0
      kids.push(pay, cancel)
    } else {
      const items = this.#cart.map((x) => {
        const c = this.#cats[x - 1]!
        return h('div', 'cart-row', h('span', '', SeatLabel(x)), h('span', 'dim', c.name), h('span', '', `${c.price} ${ev.currency}`),
          Btn('✕', 'x', () => {
            this.#cart = this.#cart.filter((y) => y !== x)
            this.#schedule()
          }))
      })
      const total = this.#cart.reduce((n, x) => n + (this.#cats[x - 1]?.price ?? 0), 0)
      const reserve = Btn(this.#cart.length ? `Reserve ${this.#cart.length} for ${total} ${ev.currency}` : 'Reserve', 'buy', () => this.#reserve({ seats: [...this.#cart] }))
      reserve.disabled = !this.#cart.length || !this.#onSale() || !!this.#busy
      kids.push(h('h3', '', `Your selection${this.#cart.length ? ` (${this.#cart.length} of ${MAX_CART})` : ''}`),
        items.length ? h('div', 'cart', ...items) : h('p', 'dim', this.#onSale() ? `Pick up to ${MAX_CART} seats on the map, or take the best seat of a category.` : 'Seats cannot be bought now.'),
        this.#email, reserve)
      if (o?.state === 'confirmed') {
        const link = h('a', 'go-link', 'Your e-tickets →')
        link.setAttribute('href', `?tickets=${encodeURIComponent(o.order)}`)
        kids.push(h('div', 'answer ok', `Paid: ${o.seats.length} ticket${o.seats.length > 1 ? 's' : ''} for ${o.total} ${o.currency}, below.`), link)
      }
      if (o?.state === 'released') kids.push(h('div', 'answer no', o.why === 'expired' ? 'Your hold ran out; the seats went back on sale.' : 'Your order was cancelled.'))
    }
    if (this.#busy) kids.push(h('div', 'answer wait', this.#busy))
    if (this.#error) kids.push(h('div', 'answer no', this.#error))
    if (this.#refused.length) kids.push(h('div', 'answers', ...this.#refused.map((t) => h('div', 'answer no', t))))
    this.#cartBox.replaceChildren(...kids)
  }

  #renderMine(ev: Event) {
    const svc = this.#svc
    const mine = [...svc.owner].filter(([seat, who]) => who === svc.name && !svc.held.has(seat)).map(([s]) => s).sort((a, b) => a - b)
    const price = svc.tally(ev.id).price
    const total = mine.reduce((n, s) => n + (price.get(s) ?? 0), 0)
    this.#mine.replaceChildren(h('h3', '', 'Your tickets'),
      ...(mine.length
        ? [...mine.map((s) => h('div', 'ticket', h('span', '', SeatLabel(s)), h('span', '', `${price.get(s) ?? '?'} ${ev.currency}`))),
            h('div', 'ticket total', h('span', '', `${mine.length} ticket${mine.length > 1 ? 's' : ''}`), h('span', '', `${total} ${ev.currency}`))]
        : [h('p', 'dim', 'None yet for this event.')]),
      h('p', 'dim small', `This browser buys as ${svc.name}.`))
  }
}
