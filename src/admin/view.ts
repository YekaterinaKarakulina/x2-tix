// The admin page: the events on the left; on the right the chosen event's dashboard, its editor
// and its journal.
//
// The dashboard shows what the box office's counts (/public/tix/stats) say: seats sold and left,
// revenue, sales in the last minute, each category's share, the seats sold over time, and when
// the box office last started, which a crash moves.  Its buttons move the sale between its
// states.  The editor holds a draft of the event: its fields, its price categories, and the
// rules that put seats into them, drawn on the seat map; a click on a section of the map puts
// it into the category the brush holds.  Save writes the draft as the event's next version.
// The journal lists every version, who wrote it and when.

import { GeometryOf, PLACES, PRESETS, Total, type Layout, type Place } from '../layout'
import { KINDS, Problems, SeatCategories, type Category, type Event, type Rule, type SaleState } from '../model'
import type { StatsMsg } from '../tixmsg'
import type { AdminService } from './service'

const SVG_NS = 'http://www.w3.org/2000/svg'
const PALETTE = ['#fbbf24', '#38bdf8', '#34d399', '#818cf8', '#94a3b8', '#fb923c', '#a78bfa', '#22d3ee']

type Tab = 'dashboard' | 'edit' | 'journal'

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const ret = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') ret.className = v
    else ret.setAttribute(k, v)
  }
  ret.append(...kids)
  return ret
}

function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const ret = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) ret.setAttribute(k, String(v))
  return ret
}

function button(text: string, cls: string, onclick: () => void): HTMLButtonElement {
  const b = h('button', { class: `btn ${cls}` }, text)
  b.addEventListener('click', onclick)
  return b
}

const money = (n: number, cur: string) => `${n.toLocaleString('en-US')} ${cur}`
const stateText: Record<SaleState, string> = { draft: 'Draft', on_sale: 'On sale', paused: 'Paused', closed: 'Closed' }

// A new event: a draft for the end of next month, with categories by distance from the stage.
function Template(): Event {
  const d = new Date(Date.now() + 30 * 86400e3)
  return {
    id: '', kind: 'concert', title: '', date: `${d.toISOString().slice(0, 10)}T20:00`, venue: 'The Arena', currency: 'EUR',
    layout: structuredClone(PRESETS[0].layout),
    categories: [
      { id: 'vip', name: 'VIP', price: 180, color: PALETTE[0] },
      { id: 'floor', name: 'Floor', price: 110, color: PALETTE[1] },
      { id: 'side', name: 'Side stands', price: 70, color: PALETTE[2] },
      { id: 'back', name: 'Back stands', price: 40, color: PALETTE[3] },
    ],
    rules: [
      { category: 'vip', section: 'Floor', rows: [1, 3] },
      { category: 'floor', section: 'Floor' },
      ...['A', 'B', 'G', 'H'].map((section) => ({ category: 'side', section })),
      ...['C', 'D', 'E', 'F'].map((section) => ({ category: 'back', section })),
    ],
    state: 'draft',
  }
}

export class AdminView {
  readonly #svc: AdminService
  readonly #list: HTMLElement
  readonly #main: HTMLElement
  readonly #status: HTMLElement
  #selected = ''
  #tab: Tab = 'dashboard'
  #draft: Event | null = null // the editor's copy; null while the editor shows the saved event
  #isNew = false
  #brush = ''
  #note = '' // the last save's outcome
  #showArchive = false // the list shows the archived events too
  #frame = 0

  constructor(root: HTMLElement, svc: AdminService) {
    this.#svc = svc
    this.#status = h('span', { class: 'status' })
    const head = h('header', { class: 'top' },
      h('div', { class: 'brand' }, h('b', {}, 'x2-tix'), h('span', {}, ' admin')),
      this.#status,
      h('span', { class: 'who' }, `signed in as ${svc.operator}`),
      button('Sign out', 'ghost', () => {
        sessionStorage.removeItem('x2tix.op')
        sessionStorage.removeItem('x2tix.opname')
        location.reload()
      }))
    this.#list = h('nav', { class: 'events' })
    this.#main = h('section', { class: 'main' })
    root.append(head, h('div', { class: 'body' }, this.#list, this.#main))
    svc.onChange(() => this.#schedule())
    setInterval(() => this.#schedule(), 1000) // the ages on the dashboard move with the clock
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

  #select(id: string, tab: Tab = 'dashboard') {
    this.#selected = id
    this.#tab = tab
    this.#draft = null
    this.#isNew = false
    this.#note = ''
    this.#schedule()
  }

  #render() {
    const svc = this.#svc
    this.#status.textContent = svc.status === 'live' ? 'live' : `${svc.status}${svc.why ? `: ${svc.why}` : ''}`
    this.#status.className = `status ${svc.status}`
    this.#renderList()
    // the editor keeps its draft while the catalog and the counts change around it
    if (this.#tab === 'edit' && this.#main.dataset.tab === 'edit' && this.#main.dataset.ev === (this.#selected || '+')) return
    this.#main.dataset.tab = this.#tab
    this.#main.dataset.ev = this.#selected || '+'
    const ev = this.#isNew ? this.#draft : svc.event(this.#selected)
    if (!ev) {
      this.#main.replaceChildren(h('div', { class: 'empty' }, svc.events().length ? 'Choose an event on the left.' : 'No events yet: create the first one.'))
      return
    }
    const tabs = h('div', { class: 'tabs' }, ...(['dashboard', 'edit', 'journal'] as Tab[]).map((t) => {
      const b = button(t === 'edit' ? 'Edit' : t[0].toUpperCase() + t.slice(1), this.#tab === t ? 'tab on' : 'tab', () => {
        this.#tab = t
        this.#main.dataset.tab = ''
        this.#schedule()
      })
      if (this.#isNew && t !== 'edit') b.disabled = true
      return b
    }))
    const title = h('div', { class: 'ev-head' },
      h('h1', {}, ev.title || 'New event'),
      h('span', { class: `badge ${ev.state}` }, stateText[ev.state]),
      h('span', { class: 'dim' }, `${ev.kind} · ${ev.venue} · ${ev.date.replace('T', ' ')} · ${ev.id || 'no id yet'}`))
    const body = this.#tab === 'dashboard' ? this.#dashboard(ev) : this.#tab === 'edit' ? this.#editor(ev) : this.#journal(ev)
    this.#main.replaceChildren(title, tabs, body)
  }

  #renderList() {
    const svc = this.#svc
    const all = svc.events()
    const narchived = all.filter((ev) => ev.archived).length
    const items = all.filter((ev) => this.#showArchive || !ev.archived || ev.id === this.#selected).map((ev) => {
      const s = svc.latest(ev.id)
      const li = h('li', { class: ev.id === this.#selected && !this.#isNew ? 'on' : '' },
        h('div', { class: 'li-title' }, ev.title, h('span', { class: `badge ${ev.archived ? 'archived' : ev.state}` }, ev.archived ? 'Archived' : stateText[ev.state])),
        h('div', { class: 'dim' }, `${ev.date.slice(0, 10)} · ${s ? `${s.sold}/${s.cap} sold` : 'no counts yet'}`))
      li.addEventListener('click', () => this.#select(ev.id))
      return li
    })
    const add = button('+ New event', 'primary wide', () => {
      this.#selected = ''
      this.#isNew = true
      this.#draft = Template()
      this.#tab = 'edit'
      this.#main.dataset.tab = ''
      this.#note = ''
      this.#schedule()
    })
    const toggle = button(this.#showArchive ? 'Hide the archive' : `Show the archive (${narchived})`, 'ghost wide', () => {
      this.#showArchive = !this.#showArchive
      this.#schedule()
    })
    this.#list.replaceChildren(add, h('ul', {}, ...items), ...(narchived ? [toggle] : []))
  }

  // ---- dashboard -------------------------------------------------------------------------------

  #dashboard(ev: Event): HTMLElement {
    const svc = this.#svc
    const s = svc.latest(ev.id)
    const hist = svc.stats.get(ev.id) ?? []
    const now = Date.now()
    const minuteAgo = [...hist].reverse().find((x) => x.at <= now - 60000)
    const perMin = s && minuteAgo ? s.sold - minuteAgo.sold : s ? s.sold - (hist[0]?.sold ?? 0) : 0
    const age = s ? Math.round((now - s.at) / 1000) : -1
    const cards = h('div', { class: 'cards' },
      this.#card('Sold', s ? `${s.sold} / ${s.cap}` : '–', s && s.cap ? `${Math.round((100 * s.sold) / s.cap)}% of the seats on sale` : ''),
      this.#card('Left', s ? String(s.cap - s.sold - (s.held ?? 0)) : '–', s && s.held ? `free; ${s.held} more held for orders not paid yet` : 'seats on sale, free'),
      this.#card('Revenue', s ? money(s.revenue, ev.currency) : '–', s ? `${s.requests} requests answered, ${s.refused} refused, since the box office started` : ''),
      this.#card('Sales / minute', s ? String(perMin) : '–', 'seats sold in the last minute'),
      this.#card('Box office', age < 0 ? 'no counts' : age <= 35 ? 'running' : `silent ${age} s`,
        s ? `started ${new Date(s.started).toLocaleString()}` : 'it writes counts each second while sales change, else each 30 s', age < 0 || age > 35 ? 'warn' : 'ok'))
    const actions = this.#stateButtons(ev)
    const cats = h('table', { class: 'cats' },
      h('tr', {}, h('th', {}, 'Category'), h('th', {}, 'Price'), h('th', {}, 'Sold'), h('th', {}, ''), h('th', {}, 'Revenue')),
      ...ev.categories.map((c) => {
        const cs = s?.categories.find((x) => x.id === c.id)
        const pct = cs && cs.cap ? (100 * cs.sold) / cs.cap : 0
        const bar = h('div', { class: 'bar' }, h('div', { class: 'fill', style: `width:${pct}%;background:${c.color}` }))
        return h('tr', {}, h('td', {}, h('i', { class: 'sw', style: `background:${c.color}` }), c.name),
          h('td', {}, money(c.price, ev.currency)), h('td', {}, cs ? `${cs.sold} / ${cs.cap}` : '–'), h('td', { class: 'barcell' }, bar),
          h('td', {}, cs ? money(cs.revenue, ev.currency) : '–'))
      }))
    return h('div', { class: 'dash' }, actions, cards, h('div', { class: 'grid2' },
      h('div', { class: 'panel' }, h('h3', {}, 'Categories'), cats),
      h('div', { class: 'panel' }, h('h3', {}, 'Seats sold over time'), this.#chart(hist), h('h3', {}, 'The hall'), this.#map(ev, false))))
  }

  #card(title: string, value: string, sub: string, cls = ''): HTMLElement {
    return h('div', { class: `card ${cls}` }, h('div', { class: 'card-t' }, title), h('div', { class: 'card-v' }, value), h('div', { class: 'card-s' }, sub))
  }

  // The buttons that move EV's sale to its next states.
  #stateButtons(ev: Event): HTMLElement {
    const go = (state: SaleState, ask = '') => () => {
      if (ask && !confirm(ask)) return
      this.#save({ ...ev, state }, `${stateText[state]}: saved`)
    }
    const b: HTMLElement[] = []
    if (ev.state === 'draft') b.push(button('▶ Open sale', 'primary', go('on_sale', `Open the sale of ${ev.title}? Buyers can buy at once.`)))
    if (ev.state === 'on_sale') b.push(button('⏸ Pause', '', go('paused')))
    if (ev.state === 'paused') b.push(button('▶ Resume', 'primary', go('on_sale')))
    if (ev.state === 'on_sale' || ev.state === 'paused') b.push(button('■ Close sale', 'danger', go('closed', `Close the sale of ${ev.title}? The box office refuses every request after it.`)))
    if (ev.state === 'closed' && !ev.archived) b.push(button('Reopen', '', go('on_sale', `Reopen the sale of ${ev.title}?`)))
    if ((ev.state === 'closed' || ev.state === 'draft') && !ev.archived) {
      b.push(button('Archive', 'ghost', () => {
        if (confirm(`Archive ${ev.title}? It leaves the list and the buyers' site; the archive keeps it.`)) this.#save({ ...ev, archived: true }, 'Archived')
      }))
    }
    if (ev.archived) b.push(button('Restore from archive', '', () => this.#save({ ...ev, archived: false }, 'Restored')))
    const link = h('a', { href: `../?event=${encodeURIComponent(ev.id)}`, target: '_blank', class: 'btn ghost' }, 'Buyers’ page ↗')
    return h('div', { class: 'actions' }, ...b, link, h('span', { class: 'note' }, this.#note))
  }

  // Seats sold over time, from the counts HIST.
  #chart(hist: StatsMsg[]): Element {
    const W = 520, H = 140
    const box = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart' })
    if (hist.length < 2) {
      const t = svg('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'chart-empty' })
      t.textContent = 'The box office writes counts as the sale moves'
      box.append(t)
      return box
    }
    const t0 = hist[0].at, t1 = hist[hist.length - 1].at
    const max = Math.max(1, hist[hist.length - 1].cap, ...hist.map((x) => x.sold))
    const pts = hist.map((x) => `${((x.at - t0) / Math.max(1, t1 - t0)) * (W - 8) + 4},${H - 4 - (x.sold / max) * (H - 24)}`)
    box.append(svg('polyline', { points: pts.join(' '), class: 'chart-line' }))
    const lbl = svg('text', { x: 4, y: 12, class: 'chart-lbl' })
    lbl.textContent = `${hist[hist.length - 1].sold} of ${max} · from ${new Date(t0).toLocaleTimeString()} to ${new Date(t1).toLocaleTimeString()}`
    box.append(lbl)
    return box
  }

  // The seat map of EV, each seat in its category's colour; with EDIT a click on a section puts
  // it into the brush's category.
  #map(ev: Event, edit: boolean): Element {
    const cats = SeatCategories(ev)
    const g = GeometryOf(ev.layout)
    const box = svg('svg', { viewBox: `0 0 ${g.viewW} ${g.viewH}`, class: `map ${edit ? 'edit' : ''}` })
    box.append(svg('rect', { x: g.stage.x, y: g.stage.y, width: g.stage.w, height: g.stage.h, rx: 10, class: 'stage' }))
    for (const sec of g.sections.values()) {
      const r = svg('rect', { x: sec.x, y: sec.y, width: sec.w, height: sec.h, rx: 6, class: 'sec', 'data-sec': sec.name })
      box.append(r)
      const t = svg('text', { x: sec.x + sec.w / 2, y: sec.y - 6, 'text-anchor': 'middle', class: 'sec-lbl' })
      t.textContent = sec.name
      box.append(t)
    }
    for (const seat of g.seats) {
      const c = cats[seat.number - 1]
      box.append(svg('circle', { cx: seat.x, cy: seat.y, r: seat.r, fill: c ? c.color : '#2a3050', 'data-sec': seat.section.name, 'data-row': seat.row }))
    }
    if (edit) {
      box.addEventListener('click', (e) => {
        const sec = (e.target as Element).getAttribute('data-sec')
        if (sec && this.#draft && this.#brush) {
          // the brush takes the whole section: its rules go, and one rule puts it all in the brush's
          // category, or none when the brush is "not for sale"
          this.#draft.rules = this.#draft.rules.filter((r) => r.section !== sec)
          if (this.#brush !== '-') this.#draft.rules.push({ category: this.#brush, section: sec })
          this.#rerenderEditor()
        }
      })
    }
    return box
  }

  // ---- editor ----------------------------------------------------------------------------------

  #rerenderEditor() {
    this.#main.dataset.tab = ''
    this.#render()
  }

  #editor(saved: Event): HTMLElement {
    if (!this.#draft) this.#draft = structuredClone(saved)
    const ev = this.#draft
    if (!this.#brush || (this.#brush !== '-' && !ev.categories.some((c) => c.id === this.#brush))) this.#brush = ev.categories[0]?.id ?? '-'
    const field = (label: string, input: HTMLElement) => h('label', { class: 'field' }, h('span', {}, label), input)
    const text = (key: 'id' | 'title' | 'venue' | 'currency', ro = false) => {
      const i = h('input', { value: ev[key] })
      if (ro) i.disabled = true
      i.addEventListener('input', () => {
        ev[key] = key === 'currency' ? i.value.toUpperCase() : i.value
        this.#refreshProblems()
      })
      return i
    }
    const kind = h('select', {}, ...KINDS.map((k) => h('option', { value: k, ...(k === ev.kind ? { selected: '' } : {}) }, k)))
    kind.addEventListener('change', () => (ev.kind = kind.value as Event['kind']))
    const date = h('input', { type: 'datetime-local', value: ev.date })
    date.addEventListener('input', () => {
      ev.date = date.value
      this.#refreshProblems()
    })
    const fields = h('div', { class: 'fields' },
      field('Title', text('title')), field('Id (in the address)', text('id', !this.#isNew)), field('Kind', kind),
      field('Date and time', date), field('Venue', text('venue')), field('Currency', text('currency')))

    // categories
    const caps = new Map<string, number>()
    for (const c of SeatCategories(ev)) if (c) caps.set(c.id, (caps.get(c.id) ?? 0) + 1)
    const catRows = ev.categories.map((c, i) => {
      const name = h('input', { value: c.name })
      name.addEventListener('input', () => {
        c.name = name.value
        this.#refreshProblems()
      })
      const price = h('input', { type: 'number', min: '0', step: '1', value: String(c.price) })
      price.addEventListener('input', () => {
        c.price = Math.round(Number(price.value))
        this.#refreshProblems()
      })
      const color = h('input', { type: 'color', value: c.color })
      color.addEventListener('input', () => {
        c.color = color.value
        this.#rerenderEditor()
      })
      const brush = button(this.#brush === c.id ? '● brush' : '○ brush', this.#brush === c.id ? 'tab on' : 'tab', () => {
        this.#brush = c.id
        this.#rerenderEditor()
      })
      const del = button('✕', 'ghost', () => {
        ev.categories.splice(i, 1)
        ev.rules = ev.rules.filter((r) => r.category !== c.id)
        this.#rerenderEditor()
      })
      if (saved.state !== 'draft' && !this.#isNew) del.title = 'Seats sold in it keep their price'
      return h('tr', {}, h('td', {}, color), h('td', {}, name), h('td', {}, price), h('td', { class: 'dim' }, `${caps.get(c.id) ?? 0} seats`), h('td', {}, brush), h('td', {}, del))
    })
    const addCat = button('+ Category', '', () => {
      const n = ev.categories.length + 1
      let id = `cat${n}`
      while (ev.categories.some((c) => c.id === id)) id += 'x'
      ev.categories.push({ id, name: `Category ${n}`, price: 50, color: PALETTE[n % PALETTE.length] })
      this.#rerenderEditor()
    })
    const offBrush = button(this.#brush === '-' ? '● not for sale' : '○ not for sale', this.#brush === '-' ? 'tab on' : 'tab', () => {
      this.#brush = '-'
      this.#rerenderEditor()
    })
    const catTable = h('table', { class: 'cats edit' }, h('tr', {}, h('th', {}, ''), h('th', {}, 'Name'), h('th', {}, `Price, ${ev.currency}`), h('th', {}, 'Capacity'), h('th', {}, ''), h('th', {}, '')), ...catRows)

    // rules
    const ruleRows = ev.rules.map((r, i) => {
      const cat = h('select', {}, ...ev.categories.map((c) => h('option', { value: c.id, ...(c.id === r.category ? { selected: '' } : {}) }, c.name)))
      cat.addEventListener('change', () => {
        r.category = cat.value
        this.#rerenderEditor()
      })
      const sec = h('select', {}, ...[...GeometryOf(ev.layout).sections.keys()].map((s) => h('option', { value: s, ...(s === r.section ? { selected: '' } : {}) }, s)))
      sec.addEventListener('change', () => {
        r.section = sec.value
        this.#rerenderEditor()
      })
      const from = h('input', { type: 'number', min: '1', value: r.rows ? String(r.rows[0]) : '', placeholder: 'all' })
      const to = h('input', { type: 'number', min: '1', value: r.rows ? String(r.rows[1]) : '', placeholder: 'all' })
      const setRows = () => {
        r.rows = from.value && to.value ? [Number(from.value), Number(to.value)] : undefined
        this.#rerenderEditor()
      }
      from.addEventListener('change', setRows)
      to.addEventListener('change', setRows)
      const up = button('↑', 'ghost', () => {
        if (i > 0) [ev.rules[i - 1], ev.rules[i]] = [ev.rules[i], ev.rules[i - 1]]
        this.#rerenderEditor()
      })
      const del = button('✕', 'ghost', () => {
        ev.rules.splice(i, 1)
        this.#rerenderEditor()
      })
      return h('tr', {}, h('td', {}, sec), h('td', { class: 'rows' }, from, '–', to), h('td', {}, cat), h('td', {}, up, del))
    })
    const addRule = button('+ Rule', '', () => {
      ev.rules.unshift({ category: ev.categories[0]?.id ?? '', section: 'Floor', rows: [1, 1] } as Rule)
      this.#rerenderEditor()
    })
    const ruleTable = h('table', { class: 'rules' }, h('tr', {}, h('th', {}, 'Section'), h('th', {}, 'Rows'), h('th', {}, 'Category'), h('th', {}, '')), ...ruleRows)

    const problems = h('ul', { class: 'problems' })
    this.#problemsEl = problems
    const save = button(this.#isNew ? 'Create event' : 'Save', 'primary', () => this.#save(ev, this.#isNew ? 'Created' : 'Saved'))
    const revert = button(this.#isNew ? 'Discard' : 'Revert', 'ghost', () => {
      if (this.#isNew) {
        this.#isNew = false
        this.#draft = null
        this.#tab = 'dashboard'
      } else {
        this.#draft = null
      }
      this.#note = ''
      this.#rerenderEditor()
    })
    this.#refreshProblems()
    return h('div', { class: 'editor' },
      h('div', { class: 'actions' }, save, revert, h('span', { class: 'note' }, this.#note)), problems,
      fields,
      this.#layoutPanel(ev),
      h('div', { class: 'grid2' },
        h('div', { class: 'panel' }, h('h3', {}, 'Price categories'), catTable, h('div', { class: 'row' }, addCat, offBrush),
          h('h3', {}, 'Rules'), h('p', { class: 'dim' }, 'A seat takes the category of the first rule that covers it; a seat no rule covers is not for sale. A click on a section of the map puts the whole section in the brush’s category.'),
          ruleTable, addRule),
        h('div', { class: 'panel' }, h('h3', {}, 'The hall'), this.#map(ev, true), this.#legend(ev))))
  }

  #problemsEl: HTMLElement | null = null

  // Whether the layout of the event being edited may change: a new event, or one whose every
  // version is a draft.  The box office holds the layout of the first version out of draft.
  #layoutOpen(ev: Event): boolean {
    return this.#isNew || (this.#svc.versions.get(ev.id) ?? []).every((v) => v.event.state === 'draft')
  }

  // The hall's layout: a preset or a copy of another event's hall to start from (an archived
  // event's hall is offered again once Restore brings the event back), then its sections,
  // nearest the stage first, each with its place, rows and seats in a row.
  #layoutPanel(ev: Event): HTMLElement {
    const open = this.#layoutOpen(ev)
    const head = h('h3', {}, `Hall layout: ${GeometryOf(ev.layout).seats.length} seats`)
    if (!ev.layout && !open) {
      return h('div', { class: 'panel' }, head, h('p', { class: 'dim' }, 'This event sells in the Arena of 1000 seats, the hall of the events before layouts; its seats stay as sold.'))
    }
    // a new layout keeps the rules of the sections it still has, and puts each new section in the first category
    const use = (layout: Layout) => {
      ev.layout = structuredClone(layout)
      const names = new Set(layout.sections.map((x) => x.name))
      ev.rules = ev.rules.filter((r) => names.has(r.section))
      for (const sec of layout.sections) {
        if (!ev.rules.some((r) => r.section === sec.name) && ev.categories[0]) ev.rules.push({ category: ev.categories[0].id, section: sec.name })
      }
      this.#rerenderEditor()
    }
    const from = h('select', {}, h('option', { value: '' }, 'Start from…'),
      ...PRESETS.map((p) => h('option', { value: `p:${p.id}` }, `${p.name} (${Total(p.layout)} seats)`)),
      ...this.#svc.events().filter((e) => e.layout && e.id !== ev.id && !e.archived).map((e) => h('option', { value: `e:${e.id}` }, `The hall of ${e.title} (${Total(e.layout!)} seats)`)))
    from.addEventListener('change', () => {
      const [kind, id] = [from.value.slice(0, 1), from.value.slice(2)]
      const layout = kind === 'p' ? PRESETS.find((p) => p.id === id)?.layout : this.#svc.event(id)?.layout
      if (layout) use(layout)
    })
    if (!open) from.disabled = true
    const layout = ev.layout ?? { sections: [] }
    const rows = layout.sections.map((sec, i) => {
      const name = h('input', { value: sec.name })
      name.addEventListener('change', () => {
        for (const r of ev.rules) if (r.section === sec.name) r.section = name.value
        sec.name = name.value
        this.#rerenderEditor()
      })
      const place = h('select', {}, ...PLACES.map((p) => h('option', { value: p, ...(p === sec.place ? { selected: '' } : {}) }, p)))
      place.addEventListener('change', () => {
        sec.place = place.value as Place
        this.#rerenderEditor()
      })
      const num = (key: 'rows' | 'perRow') => {
        const inp = h('input', { type: 'number', min: '1', value: String(sec[key]) })
        inp.addEventListener('change', () => {
          sec[key] = Math.round(Number(inp.value))
          this.#rerenderEditor()
        })
        return inp
      }
      const up = button('↑', 'ghost', () => {
        if (i > 0) [layout.sections[i - 1], layout.sections[i]] = [layout.sections[i], layout.sections[i - 1]]
        this.#rerenderEditor()
      })
      const del = button('✕', 'ghost', () => {
        layout.sections.splice(i, 1)
        ev.rules = ev.rules.filter((r) => r.section !== sec.name)
        this.#rerenderEditor()
      })
      const cells: HTMLElement[] = [name, place, num('rows'), num('perRow')]
      if (!open) for (const c of cells) (c as HTMLInputElement).disabled = true
      return h('tr', {}, ...cells.map((c) => h('td', {}, c)), h('td', { class: 'dim' }, `${sec.rows * sec.perRow}`), h('td', {}, ...(open ? [up, del] : [])))
    })
    const add = button('+ Section', '', () => {
      let n = layout.sections.length + 1
      while (layout.sections.some((x) => x.name === `Section ${n}`)) n++
      ev.layout = { sections: [...layout.sections, { name: `Section ${n}`, place: 'back', rows: 5, perRow: 20 }] }
      if (ev.categories[0]) ev.rules.push({ category: ev.categories[0].id, section: `Section ${n}` })
      this.#rerenderEditor()
    })
    const table = h('table', { class: 'rules' }, h('tr', {}, h('th', {}, 'Section'), h('th', {}, 'Place'), h('th', {}, 'Rows'), h('th', {}, 'Seats in a row'), h('th', {}, 'Seats'), h('th', {}, '')), ...rows)
    return h('div', { class: 'panel' }, head,
      h('p', { class: 'dim' }, open
        ? 'Sections nearest the stage first: their seats number in this order, and the best free seat is the lowest number. The layout holds once the sale opens.'
        : 'The sale has opened, so the layout holds: its seat numbers stay as sold.'),
      h('div', { class: 'row' }, from), table, ...(open ? [add] : []))
  }

  #refreshProblems() {
    if (!this.#problemsEl || !this.#draft) return
    const p = Problems(this.#draft)
    if (this.#isNew && this.#svc.event(this.#draft.id)) p.unshift(`an event with id ${this.#draft.id} exists already`)
    this.#problemsEl.replaceChildren(...p.map((x) => h('li', {}, x)))
  }

  #legend(ev: Event): HTMLElement {
    const caps = new Map<string, number>()
    let total = 0
    for (const c of SeatCategories(ev)) if (c) {
      caps.set(c.id, (caps.get(c.id) ?? 0) + 1)
      total++
    }
    return h('div', { class: 'legend' }, ...ev.categories.map((c: Category) =>
      h('span', {}, h('i', { class: 'sw', style: `background:${c.color}` }), `${c.name}: ${caps.get(c.id) ?? 0}`)),
      h('span', { class: 'dim' }, `on sale: ${total} of ${GeometryOf(ev.layout).seats.length}`))
  }

  // Write EV and say NOTE when it is written; the page selects it once the catalog brings it back.
  #save(ev: Event, note: string) {
    if (this.#isNew && this.#svc.event(ev.id)) {
      this.#note = `An event with id ${ev.id} exists already`
      this.#rerenderEditor()
      return
    }
    this.#svc.save(ev).then(() => {
      this.#note = `${note} at ${new Date().toLocaleTimeString()}`
      this.#selected = ev.id
      this.#isNew = false
      this.#draft = null
      this.#rerenderEditor()
    }, (e) => {
      this.#note = `Not saved: ${e instanceof Error ? e.message : e}`
      this.#rerenderEditor()
    })
  }

  // ---- journal ---------------------------------------------------------------------------------

  #journal(ev: Event): HTMLElement {
    const versions = [...(this.#svc.versions.get(ev.id) ?? [])].reverse()
    const rows = versions.map((v, i) => {
      const prev = versions[i + 1]?.event
      return h('tr', {}, h('td', {}, v.at ? new Date(v.at).toLocaleString() : '–'), h('td', {}, v.by),
        h('td', {}, h('span', { class: `badge ${v.event.state}` }, stateText[v.event.state])), h('td', { class: 'dim' }, Changes(prev, v.event)))
    })
    return h('div', { class: 'panel' }, h('h3', {}, `${versions.length} versions, newest first`),
      h('table', { class: 'journal' }, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'By'), h('th', {}, 'State'), h('th', {}, 'What changed')), ...rows))
  }
}

// What changed from version A to version B of an event, in a line.
function Changes(a: Event | undefined, b: Event): string {
  if (!a) return 'created'
  const ret: string[] = []
  for (const k of ['title', 'kind', 'date', 'venue', 'currency', 'state'] as const) {
    if (a[k] !== b[k]) ret.push(`${k}: ${a[k]} → ${b[k]}`)
  }
  for (const c of b.categories) {
    const o = a.categories.find((x) => x.id === c.id)
    if (!o) ret.push(`+ category ${c.name} ${c.price}`)
    else if (o.price !== c.price) ret.push(`${c.name}: ${o.price} → ${c.price}`)
    else if (o.name !== c.name || o.color !== c.color) ret.push(`category ${c.name} renamed or recoloured`)
  }
  for (const o of a.categories) if (!b.categories.some((c) => c.id === o.id)) ret.push(`− category ${o.name}`)
  if (JSON.stringify(a.rules) !== JSON.stringify(b.rules)) ret.push('seats moved between categories')
  if (!!a.archived !== !!b.archived) ret.push(b.archived ? 'archived' : 'restored from the archive')
  return ret.join('; ') || 'no change'
}
