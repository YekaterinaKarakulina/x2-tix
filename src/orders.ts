// The buyer's pages past the purchase: My orders (?orders), an order's e-tickets
// (?tickets=<order>), and a ticket's check (?check=<code>).
//
// My orders lists the orders this browser made (SavedOrders, service.ts), newest first, each as
// the front tells it: the event, the seats, the total and how it stands, with a link to the
// tickets of a paid one and back to the event of a held one.  The tickets page draws a card per
// seat of a paid order: the event, the seat, the price and a QR code of the address
// ?check=<code>, and prints one card a page.  Download PDF, on both pages, makes the tickets'
// PDF in the browser (ticketpdf.ts).  Door staff scan the code with a phone's camera:
// the check page asks the front whether the ticket is good and shows the event and the seat.
// The check records nothing, so a copy of a ticket checks good as often as the original.

import { CheckTicket, FetchOrder, SavedOrders, type Checked, type Order, type SavedOrder, type Service } from './service'
import type { Event } from './model'
import { h, WhenText } from './home'
import { CheckUrl, QrSvg } from './qr'
import { DownloadTickets } from './ticketpdf'

const STATE_TEXT: Record<Order['state'], string> = { held: 'Held, not paid', confirmed: 'Paid', released: 'Released' }

function Header(title: string): HTMLElement {
  const home = h('a', 'home-link', '← All events')
  home.setAttribute('href', './')
  return h('header', 'head', h('div', 'title', home, h('span', 'artist', title)))
}

function Link(text: string, href: string, cls = 'go-link'): HTMLAnchorElement {
  const a = h('a', cls, text)
  a.setAttribute('href', href)
  return a
}

const CategoryName = (ev: Event | undefined, id: string) => ev?.categories.find((c) => c.id === id)?.name ?? id

// A button that downloads paid order O's tickets as a PDF, and says so when that fails.
function PdfButton(svc: Service, o: Order): HTMLElement {
  const b = h('button', 'pdf', 'Download PDF')
  const why = h('span', 'answer no', '')
  b.onclick = () => {
    b.disabled = true
    b.textContent = 'Making the PDF…'
    why.textContent = ''
    DownloadTickets(o, svc.events.get(o.event), (id) => CategoryName(svc.events.get(o.event), id))
      .catch((e) => (why.textContent = `The PDF failed: ${e instanceof Error ? e.message : e}`))
      .finally(() => {
        b.disabled = false
        b.textContent = 'Download PDF'
      })
  }
  return h('span', 'pdf-box', b, why)
}

// Redraw at most once a frame when SVC changes.
function Redraw(svc: Service, render: () => void) {
  let frame = 0
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0
      render()
    })
  }
  svc.onChange(schedule)
  schedule()
  return schedule
}

export class OrdersView {
  readonly #list = h('div', 'orders')
  #got = new Map<string, Order | string>() // order: the front's answer, or why it failed

  constructor(root: HTMLElement, svc: Service) {
    root.append(Header('My orders'), this.#list)
    document.title = 'x2-tix: my orders'
    const saved = SavedOrders()
    const schedule = Redraw(svc, () => this.#render(svc, saved))
    for (const s of saved) {
      FetchOrder(s)
        .then((o) => this.#got.set(s.order, o))
        .catch((e) => this.#got.set(s.order, e instanceof Error ? e.message : String(e)))
        .finally(schedule)
    }
  }

  #render(svc: Service, saved: SavedOrder[]) {
    if (!saved.length) {
      this.#list.replaceChildren(h('p', 'empty', 'This browser has no orders yet. '), Link('Find an event →', './'))
      return
    }
    this.#list.replaceChildren(...saved.map((s) => {
      const ev = svc.events.get(s.event)
      const got = this.#got.get(s.order)
      const head = h('div', 'order-head', h('span', 'ec-title', ev?.title ?? s.event), h('span', 'ec-when', ev ? `${WhenText(ev)} · ${ev.venue}` : ''))
      if (got === undefined) return h('section', 'side-card order', head, h('p', 'dim', 'Loading…'))
      if (typeof got === 'string') return h('section', 'side-card order', head, h('p', 'answer no', `The box office cannot show this order: ${got}`))
      const card = h('section', `side-card order ${got.state}`, head,
        h('div', 'cart', ...got.seats.map((x) => h('div', 'cart-row', h('span', '', x.label), h('span', 'dim', CategoryName(ev, x.category)), h('span', '', `${x.price} ${got.currency}`)))),
        h('div', 'cart-row total', h('span', '', `${STATE_TEXT[got.state]}${got.state === 'released' && got.why ? ` (${got.why})` : ''}`), h('span', '', `${got.total} ${got.currency}`)))
      if (got.state === 'confirmed') card.append(h('div', 'order-links', Link('E-tickets →', `?tickets=${encodeURIComponent(s.order)}`), PdfButton(svc, got)))
      if (got.state === 'held') card.append(Link('Pay or cancel →', `?event=${encodeURIComponent(s.event)}`))
      return card
    }))
  }
}

export class TicketsView {
  readonly #body = h('div', 'tickets')
  readonly #pdf = h('span', '')
  #got: Order | string | undefined

  constructor(root: HTMLElement, svc: Service, order: string) {
    const print = h('button', 'small', 'Print')
    print.onclick = () => window.print()
    root.append(Header('E-tickets'), h('div', 'ticket-tools', Link('← My orders', '?orders', 'home-link'), h('span', 'tool-buttons', this.#pdf, print)), this.#body)
    document.title = 'x2-tix: e-tickets'
    const schedule = Redraw(svc, () => this.#render(svc))
    const s = SavedOrders().find((x) => x.order === order)
    if (!s) {
      this.#got = 'this browser did not make this order'
      schedule()
      return
    }
    FetchOrder(s)
      .then((o) => (this.#got = o))
      .catch((e) => (this.#got = e instanceof Error ? e.message : String(e)))
      .finally(schedule)
  }

  #render(svc: Service) {
    const o = this.#got
    if (o === undefined) return this.#body.replaceChildren(h('p', 'dim', 'Loading…'))
    if (typeof o === 'string') return this.#body.replaceChildren(h('p', 'answer no', `No tickets: ${o}.`))
    if (o.state !== 'confirmed') return this.#body.replaceChildren(h('p', 'answer no', `No tickets: the order is ${STATE_TEXT[o.state].toLowerCase()}.`))
    const ev = svc.events.get(o.event)
    if (!this.#pdf.firstChild) this.#pdf.append(PdfButton(svc, o))
    this.#body.replaceChildren(...o.seats.map((x) => h('article', 'eticket',
      h('div', 'et-info',
        h('div', 'ec-kind', 'Ticket'),
        h('div', 'ec-title', ev?.title ?? o.event),
        h('div', 'ec-when', ev ? WhenText(ev) : ''),
        h('div', 'ec-venue', ev?.venue ?? ''),
        h('div', 'et-seat', x.label),
        h('div', 'dim', `${CategoryName(ev, x.category)} · ${x.price} ${o.currency}`),
        h('div', 'et-code', x.code ?? '')),
      x.code ? QrSvg(CheckUrl(x.code)) : h('span', ''))))
  }
}

export class CheckView {
  constructor(root: HTMLElement, code: string) {
    const box = h('section', 'check wait', h('p', '', 'Checking the ticket…'))
    root.append(Header('Ticket check'), box)
    document.title = 'x2-tix: ticket check'
    CheckTicket(code)
      .then((r: Checked) => {
        if (r.ok === false) {
          box.className = 'check bad'
          box.replaceChildren(h('div', 'check-mark', '✕ Not valid'), h('p', '', r.why))
          return
        }
        box.className = 'check good'
        box.replaceChildren(h('div', 'check-mark', '✓ Valid ticket'), h('div', 'ec-title', r.title), h('div', 'ec-when', `${r.date.replace('T', ' ')} · ${r.venue}`),
          h('div', 'et-seat', r.label), h('div', 'dim', `${r.category} · ${r.price} ${r.currency}`))
      })
      .catch((e) => {
        box.className = 'check bad'
        box.replaceChildren(h('div', 'check-mark', 'The check failed'), h('p', '', e instanceof Error ? e.message : String(e)))
      })
  }
}
