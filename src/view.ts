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
// From x2 ts/samp_tix/src/view.ts (SDK 0.2.1).
//

// The hall as a fan sees it: the stage, every seat coloured by who holds it,
// and the counts that show each seat sells once.
//
// A seat is free, sold to a robot, sold to a fan on some page, or sold to this
// page.  A sale flashes the seat, and a refused request for a named seat
// pulses it red, so two fans who reach for one seat see who was first.  A
// click on a seat asks the box office for it.  On a narrow screen the whole
// hall is too small to tap, so the first tap zooms into the tapped section and
// the next one buys.
//
// The view redraws at most once a frame, and touches only the seats whose
// colour changed, since a rush of robots brings thousands of replies a second.
import { NSEAT, SEATS, SECTIONS, STAGE, SeatLabel, SeatOf, VIEW_H, VIEW_W, type Section } from './hall'
import { FAN_PREFIX, Service, type Result } from './service'
import { SeatCategories, type Category, type Event } from './model'

const SVG_NS = 'http://www.w3.org/2000/svg'
// below this width a tap on the whole hall zooms into a section
const NARROW_PX = 720
// how long the answer to this page's last request stays on screen
const RESULT_MS = 10000
// how many of this page's requests the My requests list shows, newest first
const NATTEMPT = 8

type SeatClass = 'free' | 'robot' | 'fan' | 'mine' | 'off'

// An SVG element of TAG with ATTRS.
function Svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const ret = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    ret.setAttribute(k, String(v))
  }
  return ret
}

// An HTML element of TAG with class CLS and text TEXT.
function Html(tag: string, cls: string, text = ''): HTMLElement {
  const ret = document.createElement(tag)
  ret.className = cls
  ret.textContent = text
  return ret
}

// What a fan reads for the seat a request asked for: seat WANT, or the best free seat when 0.
function WantText(want: number): string {
  return want > 0 ? SeatLabel(want) : 'Best free seat'
}

// What a buyer reads for a refusal of RESULT.
function RefusalText(result: Result): string {
  const texts: Record<string, string> = {
    taken: `${SeatLabel(result.want)} is taken: someone was first`,
    not_for_sale: `${WantText(result.want)} is not for sale`,
    sold_out: 'sold out',
    not_on_sale: 'the sale is not open',
    no_such_event: 'no such event',
  }
  return texts[result.reason] ?? result.reason
}

// What a buyer reads for the price of RESULT, in the event's CURRENCY.
function PriceText(result: Result, currency: string): string {
  return `${result.price} ${currency}`
}

// One line of the My requests list for answer RESULT: what was asked and what came back.
function AttemptText(result: Result, currency: string): string {
  return result.ok
    ? `${WantText(result.want)}: yours, ${SeatLabel(result.seat)}, ${PriceText(result, currency)}`
    : `${WantText(result.want)}: ${RefusalText(result)}`
}

// What a buyer reads for result RESULT of a request of this page.
function ResultText(result: Result, currency: string): string {
  return result.ok ? `Yours: ${SeatLabel(result.seat)}, ${PriceText(result, currency)}` : `${RefusalText(result)}.`
}

export class HallView {
  readonly #service: Service
  readonly #svg: SVGSVGElement
  readonly #pulse: SVGGElement
  readonly #dots: SVGElement[] = []
  readonly #drawn: SeatClass[] = []
  readonly #status: HTMLElement
  readonly #artist: HTMLElement
  readonly #venue: HTMLElement
  #stageText: SVGElement | null = null
  #catsOf: Event | null = null // the event version #cats holds
  #cats: (Category | null)[] = []
  readonly #sold: HTMLElement
  readonly #refused: HTMLElement
  readonly #double: HTMLElement
  readonly #you: HTMLElement
  readonly #result: HTMLElement
  readonly #attempts: HTMLElement
  readonly #back: HTMLButtonElement
  #zoom: Section | null = null
  #shown: Result | null = null // the answer whose removal is scheduled
  #frame = 0
  #tick = 0 // the timer that redraws once a second while a request waits

  // Draw the hall into ROOT and follow SERVICE.
  constructor(root: HTMLElement, service: Service) {
    this.#service = service
    const head = Html('header', 'head')
    const title = Html('div', 'title')
    this.#artist = Html('span', 'artist', '')
    this.#venue = Html('span', 'venue', '')
    title.append(this.#artist, this.#venue)
    this.#status = Html('span', 'status')
    head.append(title, this.#status)

    const counts = Html('div', 'counts')
    this.#sold = Html('span', 'count')
    this.#refused = Html('span', 'count')
    this.#double = Html('span', 'count double')
    counts.append(this.#sold, this.#refused, this.#double)

    this.#svg = Svg('svg', { viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, class: 'hall' }) as SVGSVGElement
    this.#svg.append(this.#drawStage())
    for (const section of SECTIONS.values()) {
      this.#svg.append(this.#drawSection(section))
    }
    const seats = Svg('g', { class: 'seats' })
    for (const seat of SEATS) {
      const dot = Svg('circle', { cx: seat.x, cy: seat.y, r: seat.r, class: 'seat free', 'data-seat': seat.number })
      dot.append(Object.assign(Svg('title', {}), { textContent: SeatLabel(seat.number) }))
      this.#dots.push(dot)
      this.#drawn.push('free')
      seats.append(dot)
    }
    this.#svg.append(seats)
    this.#pulse = Svg('g', { class: 'pulses' }) as SVGGElement
    this.#svg.append(this.#pulse)
    this.#svg.addEventListener('click', (ev) => this.#click(ev))

    const foot = Html('footer', 'foot')
    this.#back = Html('button', 'back', '← Whole hall') as HTMLButtonElement
    this.#back.addEventListener('click', () => this.#setZoom(null))
    this.#you = Html('div', 'you')
    this.#result = Html('div', 'result')
    const best = Html('button', 'best', 'Best free seat') as HTMLButtonElement
    best.addEventListener('click', () => this.#service.buy(0))
    const legend = Html('div', 'legend')
    for (const [cls, text] of [
      ['free', 'free'],
      ['robot', 'robot'],
      ['fan', 'fan'],
      ['mine', 'yours'],
    ]) {
      const item = Html('span', 'key')
      item.append(Html('i', `swatch ${cls}`), document.createTextNode(text))
      legend.append(item)
    }
    foot.append(this.#back, best, this.#result, this.#you, legend)
    this.#attempts = Html('section', 'attempts')

    root.append(head, counts, this.#svg, foot, this.#attempts)
    service.onChange(() => this.#schedule())
    this.#schedule()
  }

  // The stage, with the artist's name on it.
  #drawStage(): SVGElement {
    const ret = Svg('g', { class: 'stage' })
    ret.append(Svg('rect', { x: STAGE.x, y: STAGE.y, width: STAGE.w, height: STAGE.h, rx: 10 }))
    const text = Svg('text', { x: STAGE.x + STAGE.w / 2, y: STAGE.y + STAGE.h / 2 + 8, 'text-anchor': 'middle' })
    this.#stageText = text
    ret.append(text)
    return ret
  }

  // The outline and the name of SECTION.
  #drawSection(section: Section): SVGElement {
    const ret = Svg('g', { class: 'section' })
    ret.append(Svg('rect', { x: section.x, y: section.y, width: section.w, height: section.h, rx: 6 }))
    const text = Svg('text', { x: section.x + section.w / 2, y: section.y - 8, 'text-anchor': 'middle' })
    text.textContent = section.name === 'Floor' ? 'FLOOR' : section.name
    ret.append(text)
    return ret
  }

  // A click EV on the hall: buy the seat under it, or on a narrow screen with
  // the whole hall shown, zoom into the section of that seat.
  #click(ev: MouseEvent) {
    const target = ev.target as Element
    const number = Number(target.getAttribute?.('data-seat') ?? 0)
    const seat = SeatOf(number)
    if (seat && this.#zoom === null && window.innerWidth < NARROW_PX) {
      this.#setZoom(seat.section)
    } else if (seat) {
      this.#service.buy(number)
    }
  }

  // Show SECTION alone, or the whole hall when SECTION is null.
  #setZoom(section: Section | null) {
    this.#zoom = section
    const pad = 24
    const box = section ? [section.x - pad, section.y - pad * 2, section.w + pad * 2, section.h + pad * 3] : [0, 0, VIEW_W, VIEW_H]
    this.#svg.setAttribute('viewBox', box.join(' '))
    this.#back.style.visibility = section ? 'visible' : 'hidden'
  }

  // Redraw on the next frame, once however many changes come before it.
  #schedule() {
    if (this.#frame === 0) {
      this.#frame = requestAnimationFrame(() => {
        this.#frame = 0
        this.#render()
      })
    }
  }

  // The colour of seat NUMBER: who holds it, if anyone, and off for a free seat not on sale.
  #classOf(number: number): SeatClass {
    const who = this.#service.owner.get(number)
    let ret: SeatClass = 'free'
    if (who === undefined && this.#cats.length > 0 && !this.#cats[number - 1]) {
      ret = 'off'
    } else if (who === this.#service.name) {
      ret = 'mine'
    } else if (who !== undefined && who.startsWith(FAN_PREFIX)) {
      ret = 'fan'
    } else if (who !== undefined) {
      ret = 'robot'
    }
    return ret
  }

  // Draw the My requests list: this page's requests still waiting for an
  // answer, then its answers, newest first, NATTEMPT of them at most.  The list
  // hides while the page has asked nothing since the last reset.
  #renderAttempts() {
    const service = this.#service
    const waiting = [...service.waiting.values()].sort((a, b) => b.sent - a.sent)
    const items = [
      ...waiting.map((w) => ({ text: `${WantText(w.want)}: waiting for the box office`, cls: 'wait' })),
      ...service.results.map((r) => ({ text: AttemptText(r, service.event?.currency ?? ''), cls: r.ok ? 'ok' : 'no' })),
    ].slice(0, NATTEMPT)
    const list = Html('ol', 'attempt-list')
    for (const item of items) {
      list.append(Html('li', `attempt ${item.cls}`, item.text))
    }
    this.#attempts.replaceChildren(Html('h2', 'attempt-title', 'My requests'), list)
    this.#attempts.style.display = items.length > 0 ? '' : 'none'
  }

  // Bring the seats, the counts and the messages up to the service's fields.
  #render() {
    const service = this.#service
    const ev = service.event
    if (ev !== this.#catsOf) {
      this.#catsOf = ev
      this.#cats = ev ? SeatCategories(ev) : []
      this.#artist.textContent = ev ? ev.title : 'No event on sale'
      this.#venue.textContent = ev ? `${ev.venue}, ${ev.date.replace('T', ' ')}${ev.state === 'on_sale' ? '' : `: ${ev.state.replace('_', ' ')}`}` : ''
      if (this.#stageText) this.#stageText.textContent = ev ? `★ ${ev.title} ★` : '★ ★'
      document.title = ev ? `${ev.title}: ${ev.venue}` : 'x2-tix'
    }
    for (let i = 0; i < NSEAT; i++) {
      const cls = this.#classOf(i + 1)
      if (cls !== this.#drawn[i]) {
        this.#drawn[i] = cls
        this.#dots[i].setAttribute('class', `seat ${cls}`)
      }
    }
    for (const flash of service.drainFlashes()) {
      const seat = SeatOf(flash.seat)
      if (seat) {
        const pulse = Svg('circle', { cx: seat.x, cy: seat.y, r: seat.r, class: `pulse ${flash.kind}` })
        pulse.addEventListener('animationend', () => pulse.remove())
        this.#pulse.append(pulse)
      }
    }
    this.#sold.textContent = `Sold ${service.owner.size} / ${NSEAT}`
    this.#refused.textContent = `Refused ${service.nrefused}`
    this.#double.textContent = `Sold twice ${service.ndouble}`
    this.#double.classList.toggle('bad', service.ndouble > 0)
    this.#status.textContent = service.stalledQ() ? 'no reply yet: is the box office running?' : `${service.status}${service.why ? `: ${service.why}` : ''}`
    this.#status.className = `status ${service.status}`
    const mine = service.mySeats()
    this.#you.textContent = `You are ${service.name}${mine.length ? `, holding ${mine.map(SeatLabel).join('; ')}` : ''}`
    const last = service.results[0]
    this.#result.textContent = last && Date.now() - last.at < RESULT_MS ? ResultText(last, service.event?.currency ?? '') : ''
    this.#result.className = `result ${last?.ok ? 'ok' : 'no'}`
    if (last && last !== this.#shown) {
      this.#shown = last
      setTimeout(() => this.#schedule(), RESULT_MS)
    }
    this.#renderAttempts()
    // No reply comes to redraw the page while the box office is down, so a waiting request
    // redraws it each second until the stalled status shows.
    if (service.waiting.size > 0 && this.#tick === 0) {
      this.#tick = window.setTimeout(() => {
        this.#tick = 0
        this.#schedule()
      }, 1000)
    }
    this.#back.style.visibility = this.#zoom ? 'visible' : 'hidden'
  }
}
