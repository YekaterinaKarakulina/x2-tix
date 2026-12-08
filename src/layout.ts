// The seat map of an event: its sections, from the layout the event carries.
//
// A layout is a list of sections, nearest the stage first.  A section has a name, a place
// relative to the stage (front, left, right or back), a count of rows and a count of seats in
// a row.  Its seats take numbers in the layout's order: the first section's row 1 from seat 1
// on, then its row 2, and so on, then the next section; so the lowest free number is the free
// seat nearest the stage, which the box office sells as the best free seat.  Row 1 of a section
// faces the stage: the top row of a front or back section, the row nearest the floor of a side
// section.
//
// Build lays the sections out around the stage and gives every seat a place on the drawing: the
// front sections side by side under the stage, the left and right ones down the sides, the back
// ones across the bottom.  An event without a layout keeps the hall it was sold in, the Arena of
// hall.ts, whose 1000 seats number in another order.

import { ARENA, type Geometry, type Seat, type Section } from './hall'

export type Place = 'front' | 'left' | 'right' | 'back'
export const PLACES: Place[] = ['front', 'left', 'right', 'back']

export interface SectionSpec {
  name: string // what a buyer reads: 'VIP', 'Stand A'; unique in the layout
  place: Place
  rows: number
  perRow: number // seats in a row
}

export interface Layout {
  sections: SectionSpec[]
}

export const MAX_SEATS = 5000
const MAX_SECTIONS = 24
const MAX_ROWS = 60
const MAX_PER_ROW = 80

const CELL = 16 // the space of one seat on the drawing
const R = 5.5 // a seat's radius
const GAP = 28 // between two sections
const MARGIN = 40

// What is wrong with LAYOUT, one line each; an empty list when nothing is.
export function LayoutProblems(layout: Layout): string[] {
  const ret: string[] = []
  const names = new Set<string>()
  if (!layout.sections.length) ret.push('the layout needs a section')
  if (layout.sections.length > MAX_SECTIONS) ret.push(`a layout holds at most ${MAX_SECTIONS} sections`)
  for (const s of layout.sections) {
    if (!/^\S.{0,23}$/.test(s.name) || names.has(s.name)) ret.push(`section "${s.name}": a name of 1 to 24 characters, used once`)
    names.add(s.name)
    if (!PLACES.includes(s.place)) ret.push(`section ${s.name}: the place is one of ${PLACES.join(', ')}`)
    if (!(Number.isInteger(s.rows) && s.rows >= 1 && s.rows <= MAX_ROWS)) ret.push(`section ${s.name}: 1 to ${MAX_ROWS} rows`)
    if (!(Number.isInteger(s.perRow) && s.perRow >= 1 && s.perRow <= MAX_PER_ROW)) ret.push(`section ${s.name}: 1 to ${MAX_PER_ROW} seats in a row`)
  }
  const total = Total(layout)
  if (total > MAX_SEATS) ret.push(`the layout holds ${total} seats, more than ${MAX_SEATS}`)
  return ret
}

// The seats of LAYOUT.
export function Total(layout: Layout): number {
  return layout.sections.reduce((n, s) => n + (Number.isInteger(s.rows) && Number.isInteger(s.perRow) ? s.rows * s.perRow : 0), 0)
}

// The drawing of LAYOUT, which LayoutProblems finds nothing wrong with.
export function Build(layout: Layout): Geometry {
  const box = (s: SectionSpec) => (s.place === 'left' || s.place === 'right'
    ? { w: s.rows * CELL, h: s.perRow * CELL }
    : { w: s.perRow * CELL, h: s.rows * CELL })
  const of = (p: Place) => layout.sections.filter((s) => s.place === p)
  const front = of('front'), left = of('left'), right = of('right'), back = of('back')

  // the front row under the stage, centred on x = 0
  const frontW = front.reduce((w, s) => w + box(s).w, 0) + GAP * Math.max(0, front.length - 1)
  const stageW = Math.max(300, Math.min(frontW || 300, 640))
  const stage = { x: -stageW / 2, y: 0, w: stageW, h: 56 }
  const top = stage.y + stage.h + 44
  const at = new Map<SectionSpec, { x: number; y: number }>()
  let x = -frontW / 2
  for (const s of front) {
    at.set(s, { x, y: top })
    x += box(s).w + GAP
  }
  const frontH = Math.max(0, ...front.map((s) => box(s).h))
  const inner = Math.max(frontW, stageW) / 2 + GAP * 1.5
  // the sides, top down from beside the stage, row 1 nearest the middle
  let y = top - 20
  for (const s of left) {
    at.set(s, { x: -inner - box(s).w, y })
    y += box(s).h + GAP
  }
  const leftH = y - top
  y = top - 20
  for (const s of right) {
    at.set(s, { x: inner, y })
    y += box(s).h + GAP
  }
  const rightH = y - top
  // the back, below everything else, in tiers no wider than the hall above, each centred
  const backTop = top + Math.max(frontH + GAP * 2, leftH, rightH, 0) + 20
  const width = Math.max(frontW, inner * 2, ...back.map((s) => box(s).w))
  const tiers: SectionSpec[][] = []
  for (const s of back) {
    const tier = tiers[tiers.length - 1]
    const w = tier ? tier.reduce((n, t) => n + box(t).w + GAP, 0) + box(s).w : Infinity
    if (tier && w <= width) tier.push(s)
    else tiers.push([s])
  }
  y = backTop
  for (const tier of tiers) {
    const tw = tier.reduce((n, t) => n + box(t).w, 0) + GAP * (tier.length - 1)
    x = -tw / 2
    for (const s of tier) {
      at.set(s, { x, y })
      x += box(s).w + GAP
    }
    y += Math.max(...tier.map((t) => box(t).h)) + GAP + 16 // room for the next tier's names
  }

  // the seats, numbered in the layout's order
  const sections = new Map<string, Section>()
  const seats: Seat[] = []
  for (const s of layout.sections) {
    const p = at.get(s)!
    const b = box(s)
    const sec: Section = { name: s.name, label: s.name, x: p.x - 4, y: p.y - 4, w: b.w + 8, h: b.h + 8 }
    sections.set(s.name, sec)
    for (let row = 1; row <= s.rows; row++) {
      for (let pos = 1; pos <= s.perRow; pos++) {
        let sx = p.x + (pos - 1) * CELL, sy = p.y + (row - 1) * CELL
        if (s.place === 'left') [sx, sy] = [p.x + (s.rows - row) * CELL, p.y + (pos - 1) * CELL]
        if (s.place === 'right') [sx, sy] = [p.x + (row - 1) * CELL, p.y + (pos - 1) * CELL]
        seats.push({ number: seats.length + 1, section: sec, row, pos, x: sx + CELL / 2, y: sy + CELL / 2, r: R })
      }
    }
  }

  // move the drawing to start at the margin
  const xs = [stage.x, stage.x + stage.w, ...[...sections.values()].flatMap((s) => [s.x, s.x + s.w])]
  const ys = [stage.y, ...[...sections.values()].flatMap((s) => [s.y - 20, s.y + s.h])]
  const dx = MARGIN - Math.min(...xs), dy = MARGIN - Math.min(...ys)
  for (const s of seats) {
    s.x += dx
    s.y += dy
  }
  for (const s of sections.values()) {
    s.x += dx
    s.y += dy
  }
  return {
    seats, sections,
    stage: { x: stage.x + dx, y: stage.y + dy, w: stage.w, h: stage.h },
    viewW: Math.max(...xs) + dx + MARGIN,
    viewH: Math.max(...ys) + dy + MARGIN,
  }
}

const cache = new Map<string, Geometry>()

// The drawing of the hall of an event with LAYOUT, or of the Arena when it carries none; one
// object per distinct layout.
export function GeometryOf(layout: Layout | undefined): Geometry {
  if (!layout) return ARENA
  const key = JSON.stringify(layout)
  let ret = cache.get(key)
  if (!ret) {
    ret = Build(layout)
    cache.set(key, ret)
  }
  return ret
}

// Layouts to start from.
export const PRESETS: { id: string; name: string; layout: Layout }[] = [
  {
    id: 'arena', name: 'Arena: floor, four side and four back stands',
    layout: { sections: [
      { name: 'Floor', place: 'front', rows: 10, perRow: 20 },
      { name: 'A', place: 'left', rows: 5, perRow: 20 }, { name: 'H', place: 'right', rows: 5, perRow: 20 },
      { name: 'B', place: 'left', rows: 5, perRow: 20 }, { name: 'G', place: 'right', rows: 5, perRow: 20 },
      { name: 'C', place: 'back', rows: 5, perRow: 20 }, { name: 'D', place: 'back', rows: 5, perRow: 20 },
      { name: 'E', place: 'back', rows: 5, perRow: 20 }, { name: 'F', place: 'back', rows: 5, perRow: 20 },
    ] },
  },
  {
    id: 'club', name: 'Club: one floor',
    layout: { sections: [{ name: 'Floor', place: 'front', rows: 12, perRow: 25 }] },
  },
  {
    id: 'theatre', name: 'Theatre: stalls, circle, balcony',
    layout: { sections: [
      { name: 'Stalls', place: 'front', rows: 15, perRow: 30 },
      { name: 'Circle', place: 'back', rows: 8, perRow: 36 },
      { name: 'Balcony', place: 'back', rows: 6, perRow: 40 },
    ] },
  },
  {
    id: 'stadium', name: 'Stadium: pitch and four stands',
    layout: { sections: [
      { name: 'Pitch', place: 'front', rows: 20, perRow: 40 },
      { name: 'West', place: 'left', rows: 15, perRow: 50 },
      { name: 'East', place: 'right', rows: 15, perRow: 50 },
      { name: 'South', place: 'back', rows: 15, perRow: 60 },
    ] },
  },
]
