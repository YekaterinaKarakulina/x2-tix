// The model of a sale, which the box office, the admin page and the buyers' page share.
//
// An event (a concert, a match) takes place in the hall its layout lays out (layout.ts), or in
// the Arena of hall.ts when it carries no layout, as the events before layouts do.  The layout
// is the event's own, and it does not change once a seat sold.  The operator gives
// it price categories, each a name, a price and a colour, and rules that put seats into them: a
// section, and optionally a range of its rows.  A seat takes the category of the first rule
// that matches it; a seat no rule matches is not for sale.  So "dearer near the stage" is the
// floor's first rows in one category and the back stands in another.  The capacity of the event
// is the count of its seats on sale.
//
// The sale moves draft -> on_sale -> paused -> on_sale ... -> closed.  The box office sells
// in on_sale alone, and refuses every other request with the reason why.

import { SeatIn } from './hall'
import { GeometryOf, LayoutProblems, type Layout } from './layout'

export type Kind = 'concert' | 'match' | 'theatre' | 'other'
export type SaleState = 'draft' | 'on_sale' | 'paused' | 'closed'
export const KINDS: Kind[] = ['concert', 'match', 'theatre', 'other']
export const STATES: SaleState[] = ['draft', 'on_sale', 'paused', 'closed']

export interface Category {
  id: string // short key, unique in the event: 'vip', 'floor'
  name: string // what a buyer reads: 'VIP', 'Floor'
  price: number // in the event's currency, whole units
  color: string // #rrggbb, the colour of its seats on the map
}

export interface Rule {
  category: string // a Category id
  section: string // 'Floor', or a stand letter 'A' to 'H'
  rows?: [number, number] // the first and last row it covers; all rows when absent
}

export interface Event {
  id: string // the key: lower-case letters, digits and dashes
  kind: Kind
  title: string
  date: string // ISO 8601, local to the venue: 2026-12-31T20:00
  venue: string
  currency: string // ISO 4217: EUR, USD, RUB
  categories: Category[]
  rules: Rule[]
  state: SaleState
  layout?: Layout // the sections of its hall; the Arena when absent
  archived?: boolean // hidden from the admin's list and from buyers; a closed event or a draft alone
}

// The category of SEAT in event EV, or null when the seat is not for sale.
export function CategoryOf(ev: Event, seat: number): Category | null {
  const s = SeatIn(GeometryOf(ev.layout), seat)
  let ret: Category | null = null
  if (s) {
    for (const rule of ev.rules) {
      const inRows = !rule.rows || (s.row >= rule.rows[0] && s.row <= rule.rows[1])
      if (rule.section === s.section.name && inRows) {
        ret = ev.categories.find((c) => c.id === rule.category) ?? null
        break
      }
    }
  }
  return ret
}

// The category of every seat of EV's hall, indexed by seat number - 1; null for a seat not for sale.
export function SeatCategories(ev: Event): (Category | null)[] {
  return Array.from({ length: GeometryOf(ev.layout).seats.length }, (_, i) => CategoryOf(ev, i + 1))
}

// What is wrong with EV, one line each; an empty list when nothing is.
export function Problems(ev: Event): string[] {
  const ret: string[] = []
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(ev.id)) ret.push('the id takes 1 to 40 lower-case letters, digits and dashes')
  if (!KINDS.includes(ev.kind)) ret.push(`the kind is one of ${KINDS.join(', ')}`)
  if (!ev.title.trim()) ret.push('the event needs a title')
  if (Number.isNaN(Date.parse(ev.date))) ret.push('the date is not a date')
  if (!/^[A-Z]{3}$/.test(ev.currency)) ret.push('the currency is a three-letter code, such as EUR')
  if (!STATES.includes(ev.state)) ret.push(`the state is one of ${STATES.join(', ')}`)
  const layoutProblems = ev.layout ? LayoutProblems(ev.layout) : []
  ret.push(...layoutProblems)
  const sections = new Set(layoutProblems.length ? (ev.layout?.sections ?? []).map((x) => x.name) : GeometryOf(ev.layout).sections.keys())
  const ids = new Set<string>()
  for (const c of ev.categories) {
    if (!/^[a-z0-9-]{1,20}$/.test(c.id) || ids.has(c.id)) ret.push(`category id "${c.id}" is malformed or used twice`)
    ids.add(c.id)
    if (!(Number.isInteger(c.price) && c.price >= 0)) ret.push(`category ${c.id}: the price is a whole number from 0`)
    if (!/^#[0-9a-f]{6}$/i.test(c.color)) ret.push(`category ${c.id}: the colour is #rrggbb`)
  }
  for (const r of ev.rules) {
    if (!ids.has(r.category)) ret.push(`a rule names category "${r.category}", which the event lacks`)
    if (!sections.has(r.section)) ret.push(`a rule names section "${r.section}", which the hall lacks`)
    if (r.rows && !(Number.isInteger(r.rows[0]) && Number.isInteger(r.rows[1]) && r.rows[0] >= 1 && r.rows[0] <= r.rows[1])) {
      ret.push(`a rule's rows ${JSON.stringify(r.rows)} are not a range from row 1`)
    }
  }
  if (!layoutProblems.length && ev.state === 'on_sale' && SeatCategories(ev).every((c) => c === null)) ret.push('an event on sale needs seats on sale: give a section a category')
  if (ev.archived && ev.state !== 'closed' && ev.state !== 'draft') ret.push('only a closed event or a draft goes to the archive: close the sale first')
  return ret
}
